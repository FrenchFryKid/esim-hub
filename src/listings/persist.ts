/**
 * Turns a ListingPlan into Listing / ListingVariation rows for a shop, and publishes listings
 * to Shopee / Lazada.
 *
 * Re-planning policy: listings still in DRAFT are rebuilt freely. Published listings are never
 * reshuffled automatically: on a marketplace a listing's item id carries its reviews and
 * sales history, so moving variations between published listings is a deliberate admin
 * decision, not a side effect of a catalogue sync. `applyPlan` reports such conflicts instead.
 */
import type { Channel } from '@prisma/client';
import { normalizeProduct, NormalizedProduct } from '../catalogue/normalize';
import type { Db } from '../db';
import type { Deps } from '../deps';
import { defaultPriceSen } from '../pricing/money';
import { effectivePriceSen, getPricing } from '../pricing/service';
import { planChannel, ListingPlan } from './planner';
import { CHANNEL_RULES } from './rules';
import type { ShopeeListingPayload } from '../integrations/shopee/client';
import type { LazadaListingPayload } from '../integrations/lazada/client';

export async function loadSellableProducts(db: Db): Promise<NormalizedProduct[]> {
  const rows = await db.providerProduct.findMany({ where: { onSale: true }, select: { raw: true } });
  return rows.map((r) => normalizeProduct(JSON.parse(r.raw)));
}

export async function buildPlan(db: Db, channel: Channel): Promise<ListingPlan> {
  const cfg = await getPricing(db);
  const products = await loadSellableProducts(db);
  return planChannel(products, {
    rules: CHANNEL_RULES[channel],
    priceSen: (p) => defaultPriceSen(p.netPriceUsdCents, cfg.usdToMyr, cfg.markup),
  });
}

export interface ApplyResult {
  created: number;
  kept: number;
  removedDrafts: number;
  conflicts: string[];
}

export async function applyPlan(db: Db, shopId: string, plan: ListingPlan): Promise<ApplyResult> {
  const result: ApplyResult = { created: 0, kept: 0, removedDrafts: 0, conflicts: [] };
  const planned = new Set(plan.listings.map((l) => l.groupKey));

  // Drop drafts that are no longer part of the plan, or that will be rebuilt below.
  const drafts = await db.listing.findMany({ where: { shopId, status: 'DRAFT' }, select: { id: true } });
  if (drafts.length) {
    await db.listing.deleteMany({ where: { id: { in: drafts.map((d) => d.id) } } });
    result.removedDrafts = drafts.length;
  }

  const published = await db.listing.findMany({ where: { shopId, status: { not: 'DRAFT' } }, include: { variations: true } });
  const publishedKeys = new Set(published.map((l) => l.groupKey));
  const soldElsewhere = new Map(published.flatMap((l) => l.variations.map((v) => [v.productCode, l.title] as const)));

  for (const l of plan.listings) {
    if (publishedKeys.has(l.groupKey)) {
      result.kept++;
      continue;
    }
    const taken = l.variations.filter((v) => soldElsewhere.has(v.productCode));
    if (taken.length) {
      result.conflicts.push(`${l.title}: ${taken.length} product(s) already sold in a published listing (${soldElsewhere.get(taken[0].productCode)}); not created`);
      continue;
    }
    await db.listing.create({
      data: {
        shopId,
        destinationId: l.destinationId,
        productType: l.productType,
        groupKey: l.groupKey,
        title: l.title,
        tier1Name: l.tier1Name,
        tier2Name: l.tier2Name,
        variations: {
          create: l.variations.map((v) => ({
            shopId,
            productCode: v.productCode,
            tier1Index: v.tier1Index,
            tier1Label: v.tier1Label,
            tier2Index: v.tier2Index,
            tier2Label: v.tier2Label,
            sellerSku: v.productCode,
          })),
        },
      },
    });
    result.created++;
  }
  for (const l of published) {
    if (!planned.has(l.groupKey)) result.conflicts.push(`${l.title}: published, no longer matches the plan (left unchanged)`);
  }
  return result;
}

// ─── Publishing ─────────────────────────────────────────────────────────────

async function loadListing(db: Db, listingId: string) {
  const listing = await db.listing.findUniqueOrThrow({
    where: { id: listingId },
    include: { shop: true, destination: true, variations: { where: { active: true }, include: { product: true }, orderBy: [{ tier1Index: 'asc' }, { tier2Index: 'asc' }] } },
  });
  const cfg = await getPricing(db);
  const priced = listing.variations.map((v) => ({ ...v, priceSen: effectivePriceSen(v, v.product.netPriceUsdCents, cfg) }));
  const options = (key: 'tier1' | 'tier2') =>
    [...new Map(priced.map((v) => [v[`${key}Index`], v[`${key}Label`]])).entries()].sort((a, b) => a[0] - b[0]).map(([, label]) => label);
  return { listing, priced, tier1Options: options('tier1'), tier2Options: options('tier2') };
}

function description(dest: string, products: { ruleDesc: string | null; validityDays: number; dailyHighSpeedMb: number | null; unlimited: boolean; productType: string }[]): string {
  const validity = Math.max(...products.map((p) => p.validityDays));
  const lines = [
    `Travel eSIM for ${dest}. QR code delivered after payment; install before you fly.`,
    `Activates automatically on first connection in ${dest}. Install and activate within ${validity} days of purchase.`,
  ];
  if (products.some((p) => p.unlimited && p.productType === 'DAILY_PACK')) {
    lines.push('Unlimited plans are subject to the network’s fair-usage policy.');
  }
  return lines.join('\n');
}

export async function buildShopeePayload(db: Db, listingId: string): Promise<ShopeeListingPayload> {
  const { listing, priced, tier1Options, tier2Options } = await loadListing(db, listingId);
  return {
    item: {
      item_name: listing.title,
      description: description(listing.destination.name, priced.map((v) => v.product)),
      original_price: Math.min(...priced.map((v) => v.priceSen)) / 100,
      item_sku: listing.groupKey,
      condition: 'NEW',
    },
    tier_variation: [
      { name: listing.tier1Name, option_list: tier1Options.map((option) => ({ option })) },
      { name: listing.tier2Name, option_list: tier2Options.map((option) => ({ option })) },
    ],
    model: priced.map((v) => ({
      tier_index: [v.tier1Index, v.tier2Index],
      original_price: v.priceSen / 100,
      model_sku: v.sellerSku,
      seller_stock: [{ stock: 999 }], // virtual goods: stock is not a real constraint
    })),
  };
}

export async function buildLazadaPayload(db: Db, listingId: string): Promise<LazadaListingPayload> {
  const { listing, priced, tier1Options, tier2Options } = await loadListing(db, listingId);
  return {
    PrimaryCategory: process.env.LAZADA_ESIM_CATEGORY_ID ?? 'TBD-esim-category',
    Attributes: { name: listing.title, description: description(listing.destination.name, priced.map((v) => v.product)) },
    variation: {
      variation1: { name: listing.tier1Name, hasImage: false, customize: true, options: tier1Options },
      variation2: { name: listing.tier2Name, hasImage: false, customize: true, options: tier2Options },
    },
    Skus: priced.map((v) => ({
      SellerSku: v.sellerSku,
      price: (v.priceSen / 100).toFixed(2),
      quantity: '999',
      saleProp: { [listing.tier1Name]: v.tier1Label, [listing.tier2Name]: v.tier2Label },
    })),
  };
}

/** Creates the listing on its marketplace and stores the returned item / SKU ids. */
export async function publishListing(deps: Deps, listingId: string): Promise<void> {
  const { db } = deps;
  const listing = await db.listing.findUniqueOrThrow({ where: { id: listingId }, include: { shop: true, variations: true } });
  if (listing.externalItemId) return; // already published (idempotent)
  let itemId: string;
  let skuIds: Record<string, string>;
  if (listing.shop.channel === 'SHOPEE') {
    const payload = await buildShopeePayload(db, listingId);
    ({ itemId, modelIds: skuIds } = await deps.shopee.publishListing(payload));
  } else if (listing.shop.channel === 'LAZADA') {
    const payload = await buildLazadaPayload(db, listingId);
    ({ itemId, skuIds } = await deps.lazada.publishListing(payload));
  } else {
    await db.listing.update({ where: { id: listingId }, data: { status: 'ACTIVE', publishedAt: deps.now() } });
    return;
  }
  const cfg = await getPricing(db);
  await db.$transaction(async (tx) => {
    await tx.listing.update({ where: { id: listingId }, data: { externalItemId: itemId, status: 'ACTIVE', publishedAt: deps.now() } });
    for (const v of listing.variations) {
      const product = await tx.providerProduct.findUniqueOrThrow({ where: { productCode: v.productCode } });
      await tx.listingVariation.update({
        where: { id: v.id },
        data: { externalSkuId: skuIds[v.sellerSku] ?? null, pushedPriceSen: effectivePriceSen(v, product.netPriceUsdCents, cfg) },
      });
    }
  });
}
