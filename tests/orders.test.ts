import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { placeWebsiteOrder } from '../src/channels/website';
import { receiveShopeePush, syncShopeeOrder } from '../src/channels/shopee';
import { syncLazadaOrder } from '../src/channels/lazada';
import { config } from '../src/config';
import { ProviderError } from '../src/integrations/provider/client';
import { signShopeePush, ShopeeOrder } from '../src/integrations/shopee/client';
import { receiveProviderWebhook } from '../src/integrations/provider/webhook';
import { orderView, purchaseUnit } from '../src/orders/fulfilment';
import { runWorkerOnce } from '../src/jobs/worker';
import { formatSen } from '../src/pricing/money';
import { advance, fulfilAll, makeDeps, priceOf, PRODUCTS, providerKeys, providerSends, resetOrders, seedCatalogue, TestDeps, unitsOf } from './helpers';

let deps: TestDeps;

beforeAll(async () => {
  deps = makeDeps();
  await seedCatalogue(deps);
});

beforeEach(async () => {
  await resetOrders();
  deps.provider.orders.clear();
  deps.delivery.sent.length = 0;
});

async function websiteOrder(id: string, items: { sku: string; quantity: number }[]) {
  let total = 0;
  for (const i of items) total += (await priceOf('WEBSITE', i.sku)) * i.quantity;
  return placeWebsiteOrder(deps, { websiteOrderId: id, buyer: { email: 'buyer@example.com' }, items, amountPaid: formatSen(total) });
}

describe('website order -> one eSIM per unit -> delivery', () => {
  it('buys 3 eSIMs for an item with quantity 3 plus 1 for a second item, and delivers all 4', async () => {
    const { orderId } = await websiteOrder('W-1', [
      { sku: PRODUCTS.th10gb7d, quantity: 3 },
      { sku: PRODUCTS.hk1gb1d, quantity: 1 },
    ]);
    expect(await unitsOf(orderId)).toHaveLength(4);

    await runWorkerOnce(deps);
    expect(deps.provider.esimsBought).toBe(4);
    expect((await unitsOf(orderId)).every((u) => u.status === 'AWAITING_ISSUE')).toBe(true);

    for (const key of providerKeys(deps)) await providerSends(deps, deps.provider.issuedEvent(key));
    await runWorkerOnce(deps);

    const units = await unitsOf(orderId);
    expect(units.map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED', 'DELIVERED', 'DELIVERED']);
    expect(new Set(units.map((u) => u.iccid)).size).toBe(4);
    expect(units.every((u) => u.qrCode?.startsWith('LPA:1$'))).toBe(true);
    expect(deps.delivery.sent.flatMap((m) => m.esims)).toHaveLength(4);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('COMPLETED');

    // channelOrderNo carries our order number, line and unit
    const purchases = await prisma.providerPurchase.findMany({ orderBy: { channelOrderNo: 'asc' } });
    expect(purchases.map((p) => p.channelOrderNo)).toEqual(['WEB-W-1-1-1', 'WEB-W-1-1-2', 'WEB-W-1-1-3', 'WEB-W-1-2-1']);
  });

  it('refuses an amount that does not match our price', async () => {
    await expect(placeWebsiteOrder(deps, { websiteOrderId: 'W-X', buyer: { email: 'a@b.co' }, items: [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }], amountPaid: '1.00' })).rejects.toThrow(/does not match/);
  });
});

describe('duplicates and retries never buy or deliver a second eSIM', () => {
  it('the same website order placed twice is one order', async () => {
    const a = await websiteOrder('W-2', [{ sku: PRODUCTS.hk1gb1d, quantity: 2 }]);
    const b = await websiteOrder('W-2', [{ sku: PRODUCTS.hk1gb1d, quantity: 2 }]);
    expect(b.orderId).toBe(a.orderId);
    expect(b.created).toBe(false);
    await runWorkerOnce(deps);
    await runWorkerOnce(deps);
    expect(await prisma.order.count()).toBe(1);
    expect(await unitsOf(a.orderId)).toHaveLength(2);
    expect(deps.provider.esimsBought).toBe(2);
  });

  it('the same provider webhook twice issues and delivers once', async () => {
    const { orderId } = await websiteOrder('W-3', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    await runWorkerOnce(deps);
    const [key] = providerKeys(deps);
    const event = deps.provider.issuedEvent(key);

    const first = await providerSends(deps, event);
    const second = await providerSends(deps, event); // exact redelivery
    expect(first.reply).toEqual({ code: '0000', msg: 'success' });
    expect(second.reply).toEqual({ code: '0000', msg: 'success' });
    expect(second.outcome).toBe('duplicate delivery');

    // Same event re-sent with a new timestamp (a different body): caught by the state machine instead
    const third = await providerSends(deps, { ...event, timestamp: '2026-12-01T03:00:00Z' });
    expect(third.outcome).toBe('duplicate: already issued');

    await runWorkerOnce(deps);
    await runWorkerOnce(deps);
    expect(deps.delivery.sent.flatMap((m) => m.esims)).toHaveLength(1);
    expect(await prisma.ledgerEntry.count({ where: { orderId, type: 'ESIM_COST' } })).toBe(1);
  });

  it('a timeout on order/create is retried with the SAME idempotency key', async () => {
    const { orderId } = await websiteOrder('W-4', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    deps.provider.failNext(new ProviderError('timeout', 'RETRY_SAME_KEY', 'NETWORK'));

    await runWorkerOnce(deps);
    let [unit] = await unitsOf(orderId);
    expect(unit.status).toBe('PENDING'); // will retry
    expect(deps.provider.esimsBought).toBe(1); // the provider did receive it

    advance(deps, 60_000);
    await runWorkerOnce(deps);
    [unit] = await unitsOf(orderId);
    expect(unit.status).toBe('AWAITING_ISSUE');
    expect(deps.provider.esimsBought).toBe(1); // same key -> same provider order
    const purchases = await prisma.providerPurchase.findMany({ where: { esimUnitId: unit.id } });
    expect(purchases).toHaveLength(1);
    expect(purchases[0].requestCount).toBe(2);
  });

  it('two workers racing on the same unit send one request', async () => {
    const { orderId } = await websiteOrder('W-5', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    const [unit] = await unitsOf(orderId);
    const results = await Promise.all([purchaseUnit(deps, unit.id), purchaseUnit(deps, unit.id)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['accepted', 'skipped']);
    expect([...deps.provider.orders.values()].reduce((s, o) => s + o.calls, 0)).toBe(1);
  });

  it('a unit left in PURCHASING by a crash is retried with its original key', async () => {
    const { orderId } = await websiteOrder('W-6', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    const [unit] = await unitsOf(orderId);
    // Simulate: key committed, process died before/after the HTTP call
    await prisma.esimUnit.update({ where: { id: unit.id }, data: { status: 'PURCHASING', attemptCount: 1, claimedAt: deps.now() } });
    await prisma.providerPurchase.create({ data: { esimUnitId: unit.id, attemptNo: 1, idempotencyKey: 'key-before-crash', channelOrderNo: 'WEB-W-6-1-1' } });
    advance(deps, config.fulfilment.stalePurchasingMs + 1000);
    await runWorkerOnce(deps);
    expect(providerKeys(deps)).toEqual(['key-before-crash']);
  });
});

describe('provider failures', () => {
  it('a "no card available" webhook triggers a new attempt with a new key, which succeeds', async () => {
    const { orderId } = await websiteOrder('W-7', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    await runWorkerOnce(deps);
    const [k1] = providerKeys(deps);
    const r = await providerSends(deps, deps.provider.failedEvent(k1, '5044'));
    expect(r.outcome).toContain('retry-new-attempt');

    advance(deps, 60_000);
    await fulfilAll(deps);
    const [unit] = await unitsOf(orderId);
    expect(unit.status).toBe('DELIVERED');
    const purchases = await prisma.providerPurchase.findMany({ where: { esimUnitId: unit.id }, orderBy: { attemptNo: 'asc' } });
    expect(purchases.map((p) => [p.status, p.channelOrderNo])).toEqual([
      ['FAILED', 'WEB-W-7-1-1'],
      ['SUCCEEDED', 'WEB-W-7-1-1-R2'],
    ]);
  });

  it('a permanent error fails that unit only; the order is PARTIALLY_FAILED and costs only what was issued', async () => {
    const { orderId } = await websiteOrder('W-8', [{ sku: PRODUCTS.hk1gb1d, quantity: 2 }]);
    await runWorkerOnce(deps);
    const [k1, k2] = providerKeys(deps);
    await providerSends(deps, deps.provider.issuedEvent(k1));
    await providerSends(deps, deps.provider.failedEvent(k2, '4013', 'product not on sale'));
    await runWorkerOnce(deps);
    expect((await unitsOf(orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'FAILED']);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('PARTIALLY_FAILED');
    expect(await prisma.ledgerEntry.count({ where: { orderId, type: 'ESIM_COST' } })).toBe(1);
  });

  it('rejects a webhook with a bad signature and changes nothing', async () => {
    const { orderId } = await websiteOrder('W-9', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    await runWorkerOnce(deps);
    const [key] = providerKeys(deps);
    const forged = { ...deps.provider.issuedEvent(key), sign: 'deadbeef'.repeat(4) };
    const r = await receiveProviderWebhook(deps, forged);
    expect(r.status).toBe(401);
    expect((await unitsOf(orderId))[0].status).toBe('AWAITING_ISSUE');
  });

  it('acknowledges events for purchases it does not know (§7.1)', async () => {
    const r = await providerSends(deps, { code: '0000', msg: 'success', data: { eventType: 1, idempotencyKey: 'nope', orderInfo: { orderNo: 'PVX' } } });
    expect(r).toMatchObject({ status: 200, reply: { code: '0000', msg: 'success' }, outcome: 'ignored: unknown purchase' });
  });
});

describe('Shopee orders', () => {
  const order = (sn: string, status: string, qty = 2): ShopeeOrder => ({
    order_sn: sn,
    order_status: status,
    currency: 'MYR',
    create_time: 1764554400,
    pay_time: status === 'UNPAID' ? undefined : 1764554460,
    update_time: 1764554460,
    buyer_username: 'shopee_buyer',
    total_amount: 0,
    item_list: [{ item_id: 1, item_name: 'x', model_id: 11, model_sku: PRODUCTS.th10gb7d, model_quantity_purchased: qty, model_original_price: 35.4, model_discounted_price: 35.4 }],
  });
  const push = (sn: string, ts: number) => {
    const raw = JSON.stringify({ code: 3, shop_id: Number(config.shopee.shopId), timestamp: ts, data: { ordersn: sn, status: 'X', update_time: ts } });
    return receiveShopeePush(deps, raw, signShopeePush(config.shopee.pushUrl, raw, config.shopee.partnerKey));
  };

  it('does not buy for UNPAID, buys once when READY_TO_SHIP, ignores duplicate pushes', async () => {
    deps.shopee.orders.set('SN1', order('SN1', 'UNPAID'));
    await push('SN1', 1);
    await runWorkerOnce(deps);
    const o = await prisma.order.findFirstOrThrow({ where: { externalOrderId: 'SN1' } });
    expect(o.status).toBe('AWAITING_PAYMENT');
    expect(await unitsOf(o.id)).toHaveLength(0);
    expect(deps.provider.esimsBought).toBe(0);

    deps.shopee.orders.set('SN1', order('SN1', 'READY_TO_SHIP'));
    await push('SN1', 2);
    await push('SN1', 2); // exact duplicate push
    await push('SN1', 3); // another push for the same order
    await syncShopeeOrder(deps, 'SN1'); // and the poller
    await runWorkerOnce(deps);
    await runWorkerOnce(deps);
    expect(await unitsOf(o.id)).toHaveLength(2);
    expect(deps.provider.esimsBought).toBe(2);
  });

  it('rejects a push with a bad signature', async () => {
    const r = await receiveShopeePush(deps, '{"code":3,"data":{"ordersn":"SN9"}}', 'bad');
    expect(r.status).toBe(401);
  });
});

describe('Lazada orders', () => {
  it('one order item per unit: two items of the same SKU buy two eSIMs', async () => {
    deps.lazada.orders.set('LZ1', {
      order: { order_id: 'LZ1', statuses: ['pending'], created_at: '2026-12-01T10:00:00+08:00', updated_at: '2026-12-01T10:01:00+08:00', price: '12.00' },
      items: [
        { order_item_id: 'LI1', sku: PRODUCTS.sgUnl5d, item_price: '61.44', paid_price: '61.44', status: 'pending' },
        { order_item_id: 'LI2', sku: PRODUCTS.sgUnl5d, item_price: '61.44', paid_price: '61.44', status: 'pending' },
      ],
    });
    const r = await syncLazadaOrder(deps, 'LZ1');
    await syncLazadaOrder(deps, 'LZ1');
    await fulfilAll(deps);
    expect((await unitsOf(r.orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'DELIVERED']);
    expect(deps.provider.esimsBought).toBe(2);
  });
});

describe('buyer view', () => {
  it('shows QR codes only once issued', async () => {
    const { orderId } = await websiteOrder('W-10', [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }]);
    let view = await orderView(deps, orderId);
    expect(view.items[0].esims[0]).not.toHaveProperty('qrCode');
    await fulfilAll(deps);
    view = await orderView(deps, orderId);
    expect(view.items[0].esims[0].qrCode).toMatch(/^LPA:1\$/);
  });
});
