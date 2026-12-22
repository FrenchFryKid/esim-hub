import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { placeWebsiteOrder, requestWebsiteRefund } from '../src/channels/website';
import { syncShopeeOrder, syncShopeeReturn } from '../src/channels/shopee';
import { syncLazadaOrder, syncLazadaReverse } from '../src/channels/lazada';
import { orderView } from '../src/orders/fulfilment';
import { runWorkerOnce } from '../src/jobs/worker';
import { approveRefund, recordProviderCredit, RefundError, rejectRefund } from '../src/refunds/service';
import { orderProfit } from '../src/finance/profit';
import { formatSen } from '../src/pricing/money';
import type { ShopeeOrder } from '../src/integrations/shopee/client';
import { fulfilAll, makeDeps, priceOf, PRODUCTS, providerKeys, providerSends, resetOrders, seedCatalogue, TestDeps, unitsOf } from './helpers';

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

const DAY = 86400_000;

async function deliveredWebsiteOrder(id: string, sku: string, quantity: number) {
  const price = await priceOf('WEBSITE', sku);
  const { orderId, orderNo } = await placeWebsiteOrder(deps, { websiteOrderId: id, buyer: { email: 'b@example.com' }, items: [{ sku, quantity }], amountPaid: formatSen(price * quantity) });
  await fulfilAll(deps);
  return { orderId, orderNo, price, units: await unitsOf(orderId) };
}

/** Provider eventType 5: the eSIM started being used `daysAgo` days ago. */
async function markInUse(iccid: string, orderNo: string, daysAgo: number) {
  const at = new Date(deps.now().getTime() - daysAgo * DAY).toISOString().replace(/\.\d{3}Z$/, 'Z');
  await providerSends(deps, { code: '0000', msg: 'success', timestamp: at, data: { eventType: 5, businessType: 'ESIM', data: [{ orderNo, iccid, orderStatus: 'INUSE', statusChangeTime: at }] } });
}

describe('case 1: refund before activation', () => {
  it('website: approved automatically, full amount, eSIM revoked and hidden, provider credit recorded separately', async () => {
    const { orderId, orderNo, price, units } = await deliveredWebsiteOrder('R-1', PRODUCTS.th10gb7d, 1);
    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-1', unitIds: [units[0].id], reason: 'trip cancelled' });

    expect(refund.status).toBe('APPROVED');
    expect(refund.buyerRefundSen).toBe(price);
    expect(refund.lines[0]).toMatchObject({ unitStateAtRefund: 'NOT_ACTIVATED', buyerRefundSen: price, providerCreditUsdCents: null });

    const [unit] = await unitsOf(orderId);
    expect(unit.status).toBe('REVOKED');
    const view = await orderView(deps, orderId);
    expect(view.items[0].esims[0]).toEqual({ unitId: unit.id, status: 'REVOKED' }); // no QR, no ICCID

    // Admin got the full cost back from the provider
    const line = await recordProviderCredit(deps, refund.lines[0].id, unit.costUsdCents!, 'ops@us', 'unused, full refund');
    expect(line.providerCreditUsdCents).toBe(590);
    expect((await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe('COMPLETED');

    // Profit: we keep nothing but lose the gateway fee (sale +35.40, fee −0.89, refund −35.40, cost −23.60, credit +23.60)
    const p = await orderProfit(prisma, orderId);
    expect(p.profitSen).toBe(-Math.round(price * 0.025));
  });

  it('refund before the eSIM was bought: nothing is bought afterwards, provider credit is 0 automatically', async () => {
    const price = await priceOf('WEBSITE', PRODUCTS.hk1gb1d);
    const { orderId, orderNo } = await placeWebsiteOrder(deps, { websiteOrderId: 'R-2', buyer: { email: 'b@example.com' }, items: [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }], amountPaid: formatSen(price) });
    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-2' });
    expect(refund.status).toBe('COMPLETED');
    expect(refund.lines[0]).toMatchObject({ unitStateAtRefund: 'NOT_PURCHASED', providerCreditUsdCents: 0 });

    await runWorkerOnce(deps);
    expect(deps.provider.esimsBought).toBe(0);
    expect((await unitsOf(orderId))[0].status).toBe('CANCELLED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('CANCELLED');
  });

  it('refund while the eSIM is being issued: the late eSIM is stored for the provider claim but never delivered', async () => {
    const price = await priceOf('WEBSITE', PRODUCTS.hk1gb1d);
    const { orderId, orderNo } = await placeWebsiteOrder(deps, { websiteOrderId: 'R-3', buyer: { email: 'b@example.com' }, items: [{ sku: PRODUCTS.hk1gb1d, quantity: 1 }], amountPaid: formatSen(price) });
    await runWorkerOnce(deps); // AWAITING_ISSUE
    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-3' });
    expect(refund.lines[0].unitStateAtRefund).toBe('NOT_ISSUED');

    const r = await providerSends(deps, deps.provider.issuedEvent(providerKeys(deps)[0]));
    expect(r.outcome).toContain('not delivered');
    await runWorkerOnce(deps);

    const [unit] = await unitsOf(orderId);
    expect(unit.status).toBe('REVOKED');
    expect(unit.iccid).toBeTruthy(); // kept: needed to claim the refund from the provider
    expect(deps.delivery.sent).toHaveLength(0);
    expect((await orderView(deps, orderId)).items[0].esims[0]).not.toHaveProperty('qrCode');
    // We did pay for it, and the provider claim is still open
    expect(await prisma.ledgerEntry.count({ where: { orderId, type: 'ESIM_COST' } })).toBe(1);
    expect((await prisma.refundLine.findFirstOrThrow({ where: { refundId: refund.id } })).providerCreditUsdCents).toBeNull();
  });
});

describe('case 2: refund after a few days of use', () => {
  it('website: needs an admin, pro-rata suggestion, partial provider credit, both amounts kept apart', async () => {
    const { orderId, orderNo, price, units } = await deliveredWebsiteOrder('R-4', PRODUCTS.sgUnl5d, 1); // 5-day pass, RM 61.44
    await markInUse(units[0].iccid!, units[0].providerOrderNo!, 2); // used for 2 days

    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-4', reason: 'no signal on day 2' });
    expect(refund.status).toBe('REQUESTED'); // in use -> not automatic
    expect(refund.lines[0].unitStateAtRefund).toBe('IN_USE');
    expect(refund.lines[0].daysUsedAtRefund).toBe(2);
    expect(refund.lines[0].buyerRefundSen).toBe(Math.floor((price * 3) / 5)); // 3 of 5 days unused
    expect((await unitsOf(orderId))[0].status).toBe('DELIVERED'); // still usable until decided

    // Admin approves a goodwill amount of RM 40.00
    const approved = await approveRefund(deps, refund.id, { [refund.lines[0].id]: 4000 });
    expect(approved.status).toBe('APPROVED');
    expect(approved.buyerRefundSen).toBe(4000);
    expect((await unitsOf(orderId))[0].status).toBe('REVOKED');

    // Provider gives back only $3.00 of the $10.24 cost
    await recordProviderCredit(deps, refund.lines[0].id, 300, 'ops@us');
    const line = await prisma.refundLine.findUniqueOrThrow({ where: { id: refund.lines[0].id } });
    expect(line).toMatchObject({ buyerRefundSen: 4000, providerCreditUsdCents: 300 });

    const p = await orderProfit(prisma, orderId);
    // +61.44 sale −1.54 fee −40.00 buyer −40.96 cost (10.24 USD) +12.00 credit (3.00 USD)
    expect(p.profit).toBe('-9.06');
    expect(p.entries.map((e) => e.type)).toEqual(['CHANNEL_PAYOUT', 'PAYMENT_FEE', 'ESIM_COST', 'BUYER_REFUND', 'PROVIDER_CREDIT']);
  });

  it('a correction of the provider credit replaces the posting; more than the cost is refused', async () => {
    const { orderNo, units } = await deliveredWebsiteOrder('R-5', PRODUCTS.hk1gb1d, 1);
    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-5' });
    await expect(recordProviderCredit(deps, refund.lines[0].id, units[0].costUsdCents! + 1, 'ops')).rejects.toThrow(RefundError);
    await recordProviderCredit(deps, refund.lines[0].id, 50, 'ops');
    await recordProviderCredit(deps, refund.lines[0].id, 0, 'ops', 'provider declined after all');
    const credits = await prisma.ledgerEntry.findMany({ where: { type: 'PROVIDER_CREDIT' } });
    expect(credits).toHaveLength(1);
    expect(credits[0].amountSen).toBe(0);
  });

  it('a rejected request frees the eSIM for a later request', async () => {
    const { orderNo, units } = await deliveredWebsiteOrder('R-6', PRODUCTS.sgUnl5d, 1);
    await markInUse(units[0].iccid!, units[0].providerOrderNo!, 1);
    const first = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-6a' });
    await rejectRefund(deps, first.id);
    expect((await unitsOf(first.orderId))[0].status).toBe('DELIVERED');
    const second = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-6b' });
    expect(second.status).toBe('REQUESTED');
  });
});

describe('case 3: partial refund', () => {
  it('refunds 1 of 3 eSIMs; the other 2 stay active and visible; the same eSIM cannot be refunded twice', async () => {
    const { orderId, orderNo, price, units } = await deliveredWebsiteOrder('R-7', PRODUCTS.th10gb7d, 3);
    const refund = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-7', unitIds: [units[1].id] });
    expect(refund.lines).toHaveLength(1);
    expect(refund.buyerRefundSen).toBe(price);

    const after = await unitsOf(orderId);
    expect(after.map((u) => u.status)).toEqual(['DELIVERED', 'REVOKED', 'DELIVERED']);
    const esims = (await orderView(deps, orderId)).items[0].esims;
    expect(esims.filter((e) => 'qrCode' in e)).toHaveLength(2);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('COMPLETED');

    await expect(requestWebsiteRefund(deps, orderNo, { requestId: 'req-7b', unitIds: [units[1].id] })).rejects.toThrow(/already refunded/);
    // Retrying the SAME request id returns the same refund instead of a second one
    const again = await requestWebsiteRefund(deps, orderNo, { requestId: 'req-7', unitIds: [units[1].id] });
    expect(again.id).toBe(refund.id);
    expect(await prisma.refund.count()).toBe(1);
  });
});

describe('marketplace refunds', () => {
  const shopeeOrder = (sn: string, status: string): ShopeeOrder => ({
    order_sn: sn,
    order_status: status,
    currency: 'MYR',
    create_time: 1764554400,
    pay_time: 1764554460,
    update_time: 1764554460,
    total_amount: 106.2,
    item_list: [{ item_id: 7, item_name: 'TH 10GB', model_id: 70, model_sku: PRODUCTS.th10gb7d, model_quantity_purchased: 3, model_original_price: 35.4, model_discounted_price: 35.4 }],
  });

  it('Shopee return for 1 of 3: picks an unused eSIM, follows Shopee status, is idempotent', async () => {
    deps.shopee.orders.set('SNR', shopeeOrder('SNR', 'READY_TO_SHIP'));
    const { orderId, orderNo } = await syncShopeeOrder(deps, 'SNR');
    await fulfilAll(deps);
    const units = await unitsOf(orderId);
    await markInUse(units[0].iccid!, units[0].providerOrderNo!, 1);
    await markInUse(units[2].iccid!, units[2].providerOrderNo!, 1);

    const ret = { return_sn: 'RET1', order_sn: 'SNR', status: 'REQUESTED', refund_amount: 35.4, create_time: 1764640800, reason: 'CHANGE_MIND', item: [{ item_id: 7, model_id: 70, amount: 1, item_price: 35.4 }] };
    deps.shopee.returns.set('RET1', ret);
    const requested = await syncShopeeReturn(deps, 'RET1');
    await syncShopeeReturn(deps, 'RET1'); // polled again
    expect(requested.status).toBe('REQUESTED');
    expect(requested.lines[0].esimUnitId).toBe(units[1].id); // the one not in use
    expect(await prisma.refund.count()).toBe(1);

    deps.shopee.returns.set('RET1', { ...ret, status: 'REFUND_PAID' });
    const paid = await syncShopeeReturn(deps, 'RET1');
    expect(paid.status).toBe('APPROVED');
    expect((await unitsOf(orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'REVOKED', 'DELIVERED']);
    // Shopee pays the buyer and nets it out of the escrow: our posting is an estimate until escrow sync
    const entry = await prisma.ledgerEntry.findFirstOrThrow({ where: { orderId, type: 'BUYER_REFUND' } });
    expect(entry).toMatchObject({ amountSen: -3540, estimated: true });
    expect(orderNo).toBe('SHP-SNR');
  });

  it('Shopee cancellation after payment, before anything was bought: every unit cancelled, nothing bought', async () => {
    deps.shopee.orders.set('SNC', shopeeOrder('SNC', 'READY_TO_SHIP'));
    const { orderId } = await syncShopeeOrder(deps, 'SNC');
    deps.shopee.orders.set('SNC', shopeeOrder('SNC', 'CANCELLED'));
    await syncShopeeOrder(deps, 'SNC');
    await syncShopeeOrder(deps, 'SNC'); // again: no second refund
    await runWorkerOnce(deps);
    expect(deps.provider.esimsBought).toBe(0);
    expect((await unitsOf(orderId)).every((u) => u.status === 'CANCELLED')).toBe(true);
    const refunds = await prisma.refund.findMany({ include: { lines: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ status: 'COMPLETED', buyerRefundSen: 10620 });
  });

  it('Lazada reverse order on one of two order items', async () => {
    deps.lazada.orders.set('LZR', {
      order: { order_id: 'LZR', statuses: ['pending'], created_at: '2026-12-01T10:00:00+08:00', updated_at: '2026-12-01T10:01:00+08:00', price: '122.88' },
      items: [
        { order_item_id: 'A1', sku: PRODUCTS.sgUnl5d, item_price: '61.44', paid_price: '61.44', status: 'pending' },
        { order_item_id: 'A2', sku: PRODUCTS.sgUnl5d, item_price: '61.44', paid_price: '61.44', status: 'pending' },
      ],
    });
    const { orderId } = await syncLazadaOrder(deps, 'LZR');
    await fulfilAll(deps);
    deps.lazada.reverses.set('REV1', {
      reverse_order_id: 'REV1',
      trade_order_id: 'LZR',
      request_type: 'ONLY_REFUND',
      created_at: '2026-12-02T10:00:00+08:00',
      reverse_order_lines: [{ trade_order_line_id: 'A2', reverse_status: 'REFUND_SUCCESS', refund_amount: 6144 }],
    });
    const refund = await syncLazadaReverse(deps, 'REV1');
    expect(refund).toMatchObject({ status: 'APPROVED', buyerRefundSen: 6144 });
    expect((await unitsOf(orderId)).map((u) => u.status)).toEqual(['DELIVERED', 'REVOKED']);
  });
});

describe('guards', () => {
  it('cannot refund more than the order is worth', async () => {
    const { orderId, units } = await deliveredWebsiteOrder('R-8', PRODUCTS.hk1gb1d, 1);
    const { createRefund } = await import('../src/refunds/service');
    await expect(createRefund(deps, { orderId, source: 'WEBSITE', externalRefundId: 'x', unitIds: [units[0].id], buyerRefundSen: 999999, decision: 'APPROVE' })).rejects.toThrow(/exceeds/);
  });
});
