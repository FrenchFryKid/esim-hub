import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { getPricing, PriceRuleError, setVariationPrice, updatePricing } from '../src/pricing/service';
import { runOutbox } from '../src/jobs/outbox';
import { runWorkerOnce } from '../src/jobs/worker';
import { syncShopeeOrder } from '../src/channels/shopee';
import { syncLazadaOrder } from '../src/channels/lazada';
import { placeWebsiteOrder } from '../src/channels/website';
import { orderProfit } from '../src/finance/profit';
import { profitByDayAndChannel } from '../src/reports/profitReport';
import { formatSen } from '../src/pricing/money';
import { DEFAULT_PRICING } from '../src/pricing/service';
import { fulfilAll, makeDeps, priceOf, PRODUCTS, resetOrders, seedCatalogue, TestDeps } from './helpers';

let deps: TestDeps;

beforeAll(async () => {
  deps = makeDeps();
  await seedCatalogue(deps);
});

beforeEach(async () => {
  await resetOrders();
  deps.provider.orders.clear();
  deps.shopee.priceUpdates.length = 0;
  deps.lazada.priceUpdates.length = 0;
  await prisma.listingVariation.updateMany({ data: { priceOverrideSen: null } });
  await prisma.pricingConfig.update({ where: { id: 1 }, data: DEFAULT_PRICING });
});

const variation = (channel: 'WEBSITE' | 'SHOPEE' | 'LAZADA', productCode: string) =>
  prisma.listingVariation.findFirstOrThrow({ where: { productCode, shop: { channel } }, include: { listing: true } });

describe('pricing', () => {
  it('an admin price on Shopee is pushed to Shopee once, and does not change the website or Lazada price', async () => {
    const v = await variation('SHOPEE', PRODUCTS.th10gb7d);
    await setVariationPrice(deps, v.id, 3290, 'admin');
    await setVariationPrice(deps, v.id, 3190, 'admin'); // edited again before the worker ran
    expect(await prisma.outboxJob.count({ where: { type: 'PUSH_PRICE' } })).toBe(1); // coalesced

    await runOutbox(deps, { PUSH_PRICE: (await import('../src/pricing/service')).pushListingPrices });
    expect(deps.shopee.priceUpdates).toEqual([{ itemId: v.listing.externalItemId, prices: [{ model_id: v.externalSkuId, original_price: 31.9 }] }]);
    expect((await prisma.listingVariation.findUniqueOrThrow({ where: { id: v.id } })).pushedPriceSen).toBe(3190);

    expect(await priceOf('WEBSITE', PRODUCTS.th10gb7d)).toBe(3540);
    expect(await priceOf('LAZADA', PRODUCTS.th10gb7d)).toBe(3540);
    expect(await prisma.priceChange.count({ where: { variationId: v.id } })).toBe(2);
  });

  it('a Lazada price change goes out through the Lazada API', async () => {
    const v = await variation('LAZADA', PRODUCTS.sgUnl5d);
    await setVariationPrice(deps, v.id, 5990, 'admin');
    await runWorkerOnce(deps);
    expect(deps.lazada.priceUpdates.flat()).toEqual([{ itemId: v.listing.externalItemId, skuId: v.externalSkuId, sellerSku: PRODUCTS.sgUnl5d, price: '59.90' }]);
  });

  it('website prices are never pushed anywhere', async () => {
    const v = await variation('WEBSITE', PRODUCTS.hk1gb1d);
    await setVariationPrice(deps, v.id, 599, 'admin');
    expect(await prisma.outboxJob.count()).toBe(0);
  });

  it('refuses a Shopee price that would break the 7x range of its listing', async () => {
    const v = await variation('SHOPEE', PRODUCTS.hk1gb1d); // cheapest SKU of its listing (RM 6.72)
    await expect(setVariationPrice(deps, v.id, 100, 'admin')).rejects.toBeInstanceOf(PriceRuleError);
    expect((await prisma.listingVariation.findUniqueOrThrow({ where: { id: v.id } })).priceOverrideSen).toBeNull();
    expect(await prisma.outboxJob.count()).toBe(0);
    // The same price is fine on Lazada (no range limit)
    const lz = await variation('LAZADA', PRODUCTS.hk1gb1d);
    await expect(setVariationPrice(deps, lz.id, 100, 'admin')).resolves.toBeTruthy();
  });

  it('a new FX rate reprices every non-overridden variation and queues a push per marketplace listing', async () => {
    const r = await updatePricing(deps, { markup: '1.5', usdToMyr: '4.50' });
    expect(r.queuedListingPushes).toBe(34 + 11);
    expect(await getPricing(prisma)).toEqual({ markup: '1.5', usdToMyr: '4.50' });
    const { effectivePriceSen } = await import('../src/pricing/service');
    const v = await variation('WEBSITE', PRODUCTS.hk1gb1d);
    const p = await prisma.providerProduct.findUniqueOrThrow({ where: { productCode: PRODUCTS.hk1gb1d } });
    expect(effectivePriceSen(v, p.netPriceUsdCents, await getPricing(prisma))).toBe(756); // 1.12 × 4.5 × 1.5
  });
});

describe('profit per order', () => {
  it('Shopee: estimate first, then the escrow amount replaces it (incl. refunds)', async () => {
    deps.shopee.orders.set('SP1', {
      order_sn: 'SP1',
      order_status: 'READY_TO_SHIP',
      currency: 'MYR',
      create_time: 1764554400,
      pay_time: 1764554460,
      update_time: 1764554460,
      total_amount: 70.8,
      item_list: [{ item_id: 1, item_name: 'TH', model_id: 2, model_sku: PRODUCTS.th10gb7d, model_quantity_purchased: 2, model_original_price: 35.4, model_discounted_price: 35.4 }],
    });
    const { orderId } = await syncShopeeOrder(deps, 'SP1');
    await fulfilAll(deps);

    let p = await orderProfit(prisma, orderId);
    expect(p.provisional).toBe(true);
    // 70.80 × 88% = 62.30 estimated payout − 2 × 23.60 cost
    expect(p.profit).toBe('15.10');

    // Order completes; Shopee releases escrow of RM 61.95
    deps.shopee.orders.set('SP1', { ...deps.shopee.orders.get('SP1')!, order_status: 'COMPLETED' });
    deps.shopee.escrows.set('SP1', { order_sn: 'SP1', order_income: { escrow_amount: 61.95, commission_fee: 5.66, service_fee: 2.48, seller_transaction_fee: 0.71 } });
    await syncShopeeOrder(deps, 'SP1');
    await runWorkerOnce(deps); // SYNC_PAYOUT job
    await runWorkerOnce(deps);

    p = await orderProfit(prisma, orderId);
    expect(p.provisional).toBe(false);
    expect(p.profit).toBe('14.75');
    expect(p.entries.find((e) => e.type === 'CHANNEL_PAYOUT')!.source).toContain('escrow_amount');
    expect(p.entries.find((e) => e.type === 'ESIM_COST')!.original).toBe('USD -5.90 @ 4.00');
  });

  it('Lazada: every finance transaction is a posting; syncing twice does not double count', async () => {
    deps.lazada.orders.set('LP1', {
      order: { order_id: 'LP1', statuses: ['pending'], created_at: '2026-12-01T10:00:00+08:00', updated_at: '2026-12-01T10:01:00+08:00', price: '61.44' },
      items: [{ order_item_id: 'X1', sku: PRODUCTS.sgUnl5d, item_price: '61.44', paid_price: '61.44', status: 'pending' }],
    });
    const { orderId } = await syncLazadaOrder(deps, 'LP1');
    await fulfilAll(deps);
    deps.lazada.transactions.set('LP1', [
      { transaction_number: 'T1', transaction_type: 'Orders-Sales', fee_name: 'Item Price Credit', amount: '61.44', order_no: 'LP1', transaction_date: '2026-12-05' },
      { transaction_number: 'T2', transaction_type: 'Orders-Lazada Fees', fee_name: 'Commission', amount: '-4.92', order_no: 'LP1', transaction_date: '2026-12-05' },
      { transaction_number: 'T3', transaction_type: 'Orders-Lazada Fees', fee_name: 'Payment Fee', amount: '-1.30', order_no: 'LP1', transaction_date: '2026-12-05' },
    ]);
    const { syncPayout } = await import('../src/finance/payout');
    await syncPayout(deps, { orderId });
    await syncPayout(deps, { orderId });
    const p = await orderProfit(prisma, orderId);
    // 61.44 − 4.92 − 1.30 − 40.96 (10.24 USD)
    expect(p.profit).toBe('14.26');
    expect(p.provisional).toBe(false);
    expect(p.entries.filter((e) => e.type === 'CHANNEL_PAYOUT')).toHaveLength(3);
  });
});

describe('report: daily profit by channel', () => {
  it('aggregates orders, refunds and profit per Malaysia day and channel', async () => {
    const price = await priceOf('WEBSITE', PRODUCTS.hk1gb1d);
    for (const id of ['D1', 'D2']) {
      await placeWebsiteOrder(deps, { websiteOrderId: id, buyer: { email: 'x@y.co' }, items: [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }], amountPaid: formatSen(price), paidAt: '2026-12-01T16:30:00Z' });
    }
    await fulfilAll(deps);
    const rows = await profitByDayAndChannel(prisma, new Date('2026-12-01T16:00:00Z'), new Date('2026-12-02T16:00:00Z'));
    expect(rows).toHaveLength(1);
    // 16:30 UTC = 00:30 the next day in Malaysia
    expect(rows[0]).toMatchObject({ day: '2026-12-02', channel: 'WEBSITE', orders: 2, esimsSold: 2, esimsRefunded: 0, buyerPaid: '13.44' });
    // 2 × (6.72 − 0.17 fee − 4.48 cost) = 4.14
    expect(rows[0].profit).toBe('4.14');
  });
});
