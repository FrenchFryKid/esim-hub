/**
 * Selling prices.
 *
 *   price(variation) = variation.priceOverrideSen            (admin price for that channel)
 *                   ?? round(cost USD × usdToMyr × markup)    (default, PricingConfig)
 *
 * Overrides live on ListingVariation, which belongs to exactly one shop, so the same provider
 * product can have different prices on the website, Shopee and Lazada.
 *
 * Every change that alters a marketplace price enqueues a PUSH_PRICE job for the listing in the
 * same transaction. A change that would break the channel's listing rules (Shopee: highest ÷
 * lowest ≤ 7×) is refused, because the platform would refuse it too.
 */
import type { Channel } from '@prisma/client';
import { Db, prisma } from '../db';
import type { Deps } from '../deps';
import { enqueue } from '../jobs/outbox';
import { CHANNEL_RULES, checkListingAgainstRules } from '../listings/rules';
import { defaultPriceSen, formatSen, parseRate } from './money';

export interface PricingSettings {
  markup: string;
  usdToMyr: string;
}

export const DEFAULT_PRICING: PricingSettings = { markup: '1.5', usdToMyr: '4.00' };

export async function getPricing(db: Db = prisma): Promise<PricingSettings> {
  const row = await db.pricingConfig.findUnique({ where: { id: 1 } });
  return row ? { markup: row.markup, usdToMyr: row.usdToMyr } : DEFAULT_PRICING;
}

export function effectivePriceSen(v: { priceOverrideSen: number | null }, netPriceUsdCents: number, cfg: PricingSettings): number {
  return v.priceOverrideSen ?? defaultPriceSen(netPriceUsdCents, cfg.usdToMyr, cfg.markup);
}

export class PriceRuleError extends Error {
  constructor(readonly violations: { listingId: string; title: string; problems: string[] }[]) {
    super(`price change refused: ${violations.map((v) => `${v.title}: ${v.problems.join('; ')}`).join(' | ')}`);
  }
}

/** Prices of every variation of a listing, with optional hypothetical changes applied. */
async function listingPrices(db: Db, listingId: string, cfg: PricingSettings, change?: { variationId: string; overrideSen: number | null }) {
  const vs = await db.listingVariation.findMany({ where: { listingId, active: true }, include: { product: true } });
  return vs.map((v) => {
    const override = change && v.id === change.variationId ? change.overrideSen : v.priceOverrideSen;
    return { id: v.id, priceSen: effectivePriceSen({ priceOverrideSen: override }, v.product.netPriceUsdCents, cfg) };
  });
}

/**
 * Admin sets (or, with null, removes) the price of one variation on its channel.
 */
export async function setVariationPrice(deps: Pick<Deps, 'db' | 'now'>, variationId: string, priceSen: number | null, changedBy: string) {
  if (priceSen !== null && (!Number.isInteger(priceSen) || priceSen <= 0)) throw new Error('price must be a positive amount');
  return deps.db.$transaction(async (tx) => {
    const v = await tx.listingVariation.findUniqueOrThrow({ where: { id: variationId }, include: { listing: { include: { shop: true } } } });
    const cfg = await getPricing(tx);
    const prices = await listingPrices(tx, v.listingId, cfg, { variationId, overrideSen: priceSen });
    const check = checkListingAgainstRules(prices.map((p) => p.priceSen), CHANNEL_RULES[v.listing.shop.channel]);
    if (!check.ok) throw new PriceRuleError([{ listingId: v.listingId, title: v.listing.title, problems: check.violations }]);

    await tx.listingVariation.update({ where: { id: variationId }, data: { priceOverrideSen: priceSen } });
    await tx.priceChange.create({ data: { variationId, oldSen: v.priceOverrideSen, newSen: priceSen, changedBy } });
    if (v.listing.shop.channel !== 'WEBSITE') await enqueue(tx, 'PUSH_PRICE', v.listingId, { listingId: v.listingId }, deps.now());
    return { variationId, priceSen: prices.find((p) => p.id === variationId)!.priceSen };
  });
}

/**
 * Changes the global markup / FX rate. Every non-overridden price moves, so every marketplace
 * listing gets a push. Refused if any listing would break its channel's rules (possible when a
 * listing mixes overridden and default prices).
 */
export async function updatePricing(deps: Pick<Deps, 'db' | 'now'>, next: PricingSettings) {
  parseRate(next.markup);
  parseRate(next.usdToMyr);
  return deps.db.$transaction(async (tx) => {
    const listings = await tx.listing.findMany({ include: { shop: true } });
    const violations: PriceRuleError['violations'] = [];
    for (const l of listings) {
      const prices = await listingPrices(tx, l.id, next);
      const check = checkListingAgainstRules(prices.map((p) => p.priceSen), CHANNEL_RULES[l.shop.channel as Channel]);
      if (!check.ok) violations.push({ listingId: l.id, title: l.title, problems: check.violations });
    }
    if (violations.length) throw new PriceRuleError(violations);

    await tx.pricingConfig.upsert({ where: { id: 1 }, create: { id: 1, ...next }, update: next });
    let queued = 0;
    for (const l of listings) {
      if (l.shop.channel === 'WEBSITE') continue;
      await enqueue(tx, 'PUSH_PRICE', l.id, { listingId: l.id }, deps.now());
      queued++;
    }
    return { queuedListingPushes: queued };
  });
}

/**
 * PUSH_PRICE job: sends every variation of the listing whose current price differs from what
 * the channel last accepted. Reads current prices, so it is safe to run any number of times.
 */
export async function pushListingPrices(deps: Deps, payload: { listingId: string }) {
  const { db } = deps;
  const listing = await db.listing.findUniqueOrThrow({ where: { id: payload.listingId }, include: { shop: true } });
  if (!listing.externalItemId) return; // not published yet: the price goes out with the listing
  const cfg = await getPricing(db);
  const vs = await db.listingVariation.findMany({ where: { listingId: listing.id, active: true }, include: { product: true } });
  const changed = vs
    .map((v) => ({ v, price: effectivePriceSen(v, v.product.netPriceUsdCents, cfg) }))
    .filter(({ v, price }) => v.externalSkuId && v.pushedPriceSen !== price);
  if (changed.length === 0) return;

  if (listing.shop.channel === 'SHOPEE') {
    // update_price takes a price_list per item: one call for the whole listing.
    await deps.shopee.updatePrice(
      listing.externalItemId,
      changed.map(({ v, price }) => ({ model_id: v.externalSkuId!, original_price: price / 100 })),
    );
  } else if (listing.shop.channel === 'LAZADA') {
    await deps.lazada.updatePrice(
      changed.map(({ v, price }) => ({ itemId: listing.externalItemId!, skuId: v.externalSkuId!, sellerSku: v.sellerSku, price: formatSen(price) })),
    );
  }
  for (const { v, price } of changed) {
    await db.listingVariation.update({ where: { id: v.id }, data: { pushedPriceSen: price } });
  }
}
