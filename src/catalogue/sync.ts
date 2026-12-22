/**
 * Catalogue sync: mirrors the provider's `products/list` into ProviderProduct.
 * The provider has no change feed, so this is polled (e.g. hourly). Products that disappear are
 * marked onSale = false and their variations deactivated (they stay in the DB: past orders
 * reference them).
 */
import type { Deps } from '../deps';
import { normalizeProduct, ProviderProductInfo } from './normalize';

export interface SyncResult {
  total: number;
  created: number;
  updated: number;
  delisted: number;
}

export async function syncCatalogue(deps: Pick<Deps, 'db' | 'provider' | 'now'>): Promise<SyncResult> {
  const { db, provider } = deps;
  const now = deps.now();

  // 1. Pull every page (pageSize ≤ 100, §1004).
  const all: ProviderProductInfo[] = [];
  for (let page = 1; ; page++) {
    const res = await provider.listProducts(page, 100);
    all.push(...res.list);
    if (res.list.length === 0 || all.length >= res.total) break;
  }

  // 2. Upsert.
  let created = 0;
  let updated = 0;
  const seen = new Set<string>();
  for (const raw of all) {
    const p = normalizeProduct(raw);
    seen.add(p.productCode);
    await db.destination.upsert({
      where: { id: p.destinationId },
      create: { id: p.destinationId, name: p.destinationName, countryCodes: p.countryCodes.join(',') },
      update: {},
    });
    const data = {
      destinationId: p.destinationId,
      productType: p.productType,
      name: p.name,
      netPriceUsdCents: p.netPriceUsdCents,
      usageDays: p.usageDays,
      validityDays: p.validityDays,
      dataLimited: p.dataLimited,
      dataTotalMb: p.dataTotalMb,
      dailyHighSpeedMb: p.dailyHighSpeedMb,
      unlimited: p.unlimited,
      dataKey: p.dataKey,
      dataLabel: p.dataLabel,
      activeType: p.activeType,
      periodType: p.periodType,
      cardType: p.cardType,
      limitSpeed: p.limitSpeed,
      ruleDesc: p.ruleDesc,
      providerModifiedAt: p.providerModifiedAt,
      onSale: true,
      lastSyncedAt: now,
      raw: JSON.stringify(raw),
    };
    const existing = await db.providerProduct.findUnique({ where: { productCode: p.productCode }, select: { productCode: true } });
    if (existing) {
      await db.providerProduct.update({ where: { productCode: p.productCode }, data });
      updated++;
    } else {
      await db.providerProduct.create({ data: { productCode: p.productCode, ...data } });
      created++;
    }
  }

  // 3. Delist what the provider no longer sells.
  const gone = await db.providerProduct.findMany({
    where: { onSale: true, productCode: { notIn: [...seen] } },
    select: { productCode: true },
  });
  if (gone.length) {
    const codes = gone.map((g) => g.productCode);
    await db.providerProduct.updateMany({ where: { productCode: { in: codes } }, data: { onSale: false } });
    await db.listingVariation.updateMany({ where: { productCode: { in: codes } }, data: { active: false } });
  }

  return { total: all.length, created, updated, delisted: gone.length };
}
