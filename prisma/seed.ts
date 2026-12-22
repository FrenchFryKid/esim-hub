/**
 * Seed: pricing defaults, the three shops, the provider catalogue, and the planned listings on every
 * shop. Safe to run again (upserts; draft listings are rebuilt, published ones kept).
 * In mock mode listings are also "published" to the fake marketplaces so item/SKU ids exist.
 */
import { config } from '../src/config';
import { createDeps } from '../src/deps';
import { syncCatalogue } from '../src/catalogue/sync';
import { applyPlan, buildPlan, publishListing } from '../src/listings/persist';
import { DEFAULT_PRICING } from '../src/pricing/service';

async function main() {
  const deps = createDeps();
  const { db } = deps;

  await db.pricingConfig.upsert({ where: { id: 1 }, create: { id: 1, ...DEFAULT_PRICING }, update: {} });

  const shops = [
    { channel: 'WEBSITE' as const, name: 'Our website', externalShopId: 'web' },
    { channel: 'SHOPEE' as const, name: 'Shopee MY', externalShopId: config.shopee.shopId },
    { channel: 'LAZADA' as const, name: 'Lazada MY', externalShopId: config.lazada.sellerId },
  ];
  for (const s of shops) {
    await db.shop.upsert({ where: { channel_externalShopId: { channel: s.channel, externalShopId: s.externalShopId } }, create: s, update: { name: s.name } });
  }

  const sync = await syncCatalogue(deps);
  console.log(`catalogue: ${sync.total} products (${sync.created} new, ${sync.updated} updated, ${sync.delisted} delisted)`);

  for (const shop of await db.shop.findMany()) {
    const plan = await buildPlan(db, shop.channel);
    const applied = await applyPlan(db, shop.id, plan);
    console.log(`${shop.name}: ${plan.listings.length} listings planned, ${applied.created} created, ${applied.kept} kept, ${plan.dropped.length} products dropped`);
    for (const c of applied.conflicts) console.warn(`  ! ${c}`);
    if (shop.channel === 'WEBSITE' || config.integrationMode === 'mock') {
      const drafts = await db.listing.findMany({ where: { shopId: shop.id, status: 'DRAFT' }, select: { id: true } });
      for (const l of drafts) await publishListing(deps, l.id);
    }
  }
  await db.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
