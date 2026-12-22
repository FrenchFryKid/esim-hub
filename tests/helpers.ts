import { config } from '../src/config';
import { prisma } from '../src/db';
import type { Deps } from '../src/deps';
import { syncCatalogue } from '../src/catalogue/sync';
import { MockProviderClient } from '../src/integrations/provider/client';
import { computeSign } from '../src/integrations/provider/signature';
import { receiveProviderWebhook } from '../src/integrations/provider/webhook';
import { MockShopeeClient } from '../src/integrations/shopee/client';
import { MockLazadaClient } from '../src/integrations/lazada/client';
import { applyPlan, buildPlan, publishListing } from '../src/listings/persist';
import { StubDelivery } from '../src/orders/delivery';
import { DEFAULT_PRICING } from '../src/pricing/service';
import { runWorkerOnce } from '../src/jobs/worker';

export interface TestDeps extends Deps {
  provider: MockProviderClient;
  shopee: MockShopeeClient;
  lazada: MockLazadaClient;
  delivery: StubDelivery;
  clock: { now: Date };
}

export function makeDeps(): TestDeps {
  const clock = { now: new Date('2026-12-01T02:00:00Z') };
  return {
    db: prisma,
    provider: MockProviderClient.fromFile(config.provider.catalogueFile),
    shopee: new MockShopeeClient(),
    lazada: new MockLazadaClient(),
    delivery: new StubDelivery(false),
    now: () => clock.now,
    clock,
  };
}

/** Advance the fake clock. */
export function advance(deps: TestDeps, ms: number) {
  deps.clock.now = new Date(deps.clock.now.getTime() + ms);
}

/** Removes all transactional data, keeps catalogue/shops/listings. */
export async function resetOrders() {
  await prisma.ledgerEntry.deleteMany();
  await prisma.refundLine.deleteMany();
  await prisma.refund.deleteMany();
  await prisma.providerPurchase.deleteMany();
  await prisma.esimUnit.deleteMany();
  await prisma.orderItem.deleteMany();
  await prisma.order.deleteMany();
  await prisma.inboundEvent.deleteMany();
  await prisma.outboxJob.deleteMany();
}

let seeded = false;
/** Catalogue, shops and published listings: done once per test file. */
export async function seedCatalogue(deps: TestDeps) {
  if (seeded) return;
  await resetOrders();
  await prisma.priceChange.deleteMany();
  await prisma.listingVariation.deleteMany();
  await prisma.listing.deleteMany();
  await prisma.pricingConfig.upsert({ where: { id: 1 }, create: { id: 1, ...DEFAULT_PRICING }, update: DEFAULT_PRICING });
  for (const s of [
    { channel: 'WEBSITE' as const, name: 'Website', externalShopId: 'web' },
    { channel: 'SHOPEE' as const, name: 'Shopee MY', externalShopId: config.shopee.shopId },
    { channel: 'LAZADA' as const, name: 'Lazada MY', externalShopId: config.lazada.sellerId },
  ]) {
    await prisma.shop.upsert({ where: { channel_externalShopId: { channel: s.channel, externalShopId: s.externalShopId } }, create: s, update: {} });
  }
  if ((await prisma.providerProduct.count()) < 570) await syncCatalogue(deps);
  for (const shop of await prisma.shop.findMany()) {
    await applyPlan(prisma, shop.id, await buildPlan(prisma, shop.channel));
    for (const l of await prisma.listing.findMany({ where: { shopId: shop.id } })) await publishListing(deps, l.id);
  }
  seeded = true;
}

export const PRODUCTS = {
  // RM 6.72 day pass (1.12 USD × 1.5 × 4)
  hk1gb1d: 'A-0136-ES-AU-ab2-D-1D/60D-1GB',
  // Thailand 10GB/7 days data plan, 5.90 USD -> RM 35.40
  th10gb7d: 'A-0021-ES-AU-T-ab2-7D/60D-10GB',
  // Singapore unlimited 5 days, 10.24 USD -> RM 61.44
  sgUnl5d: 'A-0058-ES-AU-ab2-D-5D/60D-Unlimited',
};

export async function priceOf(channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA', productCode: string) {
  const v = await prisma.listingVariation.findFirstOrThrow({ where: { productCode, shop: { channel } }, include: { product: true } });
  return v.priceOverrideSen ?? v.product.netPriceUsdCents * 6;
}

export function signed<T extends object>(body: T): T & { sign: string } {
  return { ...body, sign: computeSign(body as Record<string, unknown>, config.provider.webhookSecret) };
}

export async function providerSends(deps: TestDeps, body: object) {
  return receiveProviderWebhook(deps, signed(body));
}

/** Idempotency keys the provider has seen, in order. */
export function providerKeys(deps: TestDeps): string[] {
  return [...deps.provider.orders.keys()];
}

/** Worker step + the provider issuing every eSIM it was asked for (success webhooks). */
export async function fulfilAll(deps: TestDeps) {
  await runWorkerOnce(deps);
  const pending = await prisma.providerPurchase.findMany({ where: { status: 'ACCEPTED' } });
  for (const p of pending) await providerSends(deps, deps.provider.issuedEvent(p.idempotencyKey));
  await runWorkerOnce(deps); // delivery
}

export async function unitsOf(orderId: string) {
  return prisma.esimUnit.findMany({ where: { orderItem: { orderId } }, orderBy: [{ orderItem: { lineNo: 'asc' } }, { unitIndex: 'asc' }] });
}
