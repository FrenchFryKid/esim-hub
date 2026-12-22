/**
 * The end-to-end walkthrough behind the UI's "Run demo" button (POST /api/admin/demo/run). It drives the HTTP API with the in-memory provider/Shopee fakes:
 *
 * 1. a website order with quantity 3 + 1 -> 4 eSIMs bought, provider webhooks (one duplicated), delivery
 * 2. refund case 3 + 1: refund 1 of the 3 eSIMs before activation (automatic), provider credit recorded
 * 3. refund case 2: an eSIM used for 2 days, admin approves a partial amount, provider credits part
 * 4. a Shopee order: UNPAID push, then READY_TO_SHIP push twice -> bought once
 * 5. a Shopee price change pushed to Shopee
 * 6. profit per order and the daily report
 */
import type { FastifyInstance } from 'fastify';
import { config } from '../config';
import type { Deps } from '../deps';
import { MockProviderClient } from '../integrations/provider/client';
import { computeSign } from '../integrations/provider/signature';
import { MockShopeeClient, signShopeePush } from '../integrations/shopee/client';
import { StubDelivery } from '../orders/delivery';

export interface DemoStep {
  title: string;
  lines: string[];
  /** Orders this step created or touched, so the UI can link to them. */
  orders?: string[];
  /** Rows to show as a table (the report). */
  table?: Record<string, unknown>[];
}

export interface DemoMocks {
  provider: MockProviderClient;
  shopee: MockShopeeClient;
  delivery: StubDelivery;
}

/** The fakes the demo needs, if this deps object is running on them. */
export function demoMocks(deps: Deps): DemoMocks | null {
  const { provider, shopee, delivery } = deps;
  if (provider instanceof MockProviderClient && shopee instanceof MockShopeeClient && delivery instanceof StubDelivery) {
    return { provider, shopee, delivery };
  }
  return null;
}

export async function runDemo(app: FastifyInstance, deps: Deps, mocks: DemoMocks, onStep: (s: DemoStep) => void = () => {}): Promise<DemoStep[]> {
  const { provider, shopee, delivery } = mocks;
  const ADMIN = { authorization: `Bearer ${config.adminToken}` };
  const run = Date.now().toString(36).toUpperCase();
  const steps: DemoStep[] = [];
  let step: DemoStep = { title: '', lines: [] };
  const begin = (title: string) => {
    step = { title, lines: [] };
    steps.push(step);
  };
  const log = (line: string) => step.lines.push(line);
  const done = () => onStep(step);

  async function call(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.inject({
      method,
      url,
      payload: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    });
    const json = res.body ? JSON.parse(res.body) : null;
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body}`);
    return json;
  }
  const admin = (m: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => call(m, url, body, ADMIN);
  const signed = (b: object) => ({ ...b, sign: computeSign(b as Record<string, unknown>, config.provider.webhookSecret) });
  const esimLine = (e: any) => `${e.status.padEnd(9)} ${e.qrCode ? `${e.iccid} ${e.qrCode.slice(0, 40)}…` : '(no QR shown)'}`;

  async function issueAll() {
    for (const [key] of provider.orders) {
      const p = await deps.db.providerPurchase.findUnique({ where: { idempotencyKey: key } });
      if (p?.status === 'ACCEPTED') await call('POST', '/webhooks/provider', signed(provider.issuedEvent(key)));
    }
  }

  begin('Listings per channel');
  for (const ch of ['WEBSITE', 'SHOPEE', 'LAZADA']) {
    const ls = await admin('GET', `/api/admin/listings?channel=${ch}`);
    log(`${ch.padEnd(8)} ${ls.length} listings, ${ls.reduce((s: number, l: any) => s + l.variations.length, 0)} variations`);
  }
  done();

  // ── 1 ──
  begin('1. Website order: 3 × Thailand 10GB/7 days + 1 × HK 1GB/day 1 day');
  const th = 'A-0021-ES-AU-T-ab2-7D/60D-10GB';
  const hk = 'A-0136-ES-AU-ab2-D-1D/60D-1GB';
  const boughtBefore = provider.esimsBought;
  const sentBefore = delivery.sent.length;
  const body = { websiteOrderId: `DEMO-${run}`, buyer: { name: 'Aisyah', email: 'aisyah@example.com' }, items: [{ sku: th, quantity: 3 }, { sku: hk, quantity: 1 }], amountPaid: '112.92' };
  let order = await call('POST', '/api/website/orders', body);
  await call('POST', '/api/website/orders', body); // the website retries the same call
  step.orders = [order.orderNo];
  log(`order ${order.orderNo}: ${order.items.map((i: any) => `${i.quantity} × ${i.title}`).join(' + ')}`);
  log('the website sent the same order twice (a retry)');
  await admin('POST', '/api/admin/jobs/run');
  log(`provider order/create calls: ${provider.esimsBought - boughtBefore} eSIMs (no duplicate from the retried order)`);
  const firstKey = [...provider.orders].find(([, o]) => o.req.channelOrderNo.startsWith(`${order.orderNo}-`))![0];
  await issueAll();
  const dup = await call('POST', '/webhooks/provider', signed(provider.issuedEvent(firstKey)));
  log(`same provider webhook again -> we reply ${JSON.stringify(dup)}, nothing re-issued`);
  await admin('POST', '/api/admin/jobs/run');
  order = await call('GET', `/api/website/orders/${order.orderNo}`);
  const sent = delivery.sent.slice(sentBefore).filter((m) => m.orderNo === order.orderNo);
  log(`status ${order.status}; delivery messages: ${sent.length}, eSIMs sent: ${sent.flatMap((m) => m.esims).length}`);
  order.items.flatMap((i: any) => i.esims).forEach((e: any) => log('  ' + esimLine(e)));
  done();

  // ── 2 ──
  begin('2. Partial refund before activation: buyer returns 1 of the 3 Thailand eSIMs');
  step.orders = [order.orderNo];
  const thUnits = order.items[0].esims;
  const r1 = await call('POST', `/api/website/orders/${order.orderNo}/refunds`, { requestId: `RF1-${run}`, unitIds: [thUnits[2].unitId], reason: 'one traveller cancelled' });
  log(`refund ${r1.status}: buyer gets RM ${(r1.buyerRefundSen / 100).toFixed(2)} (eSIM state ${r1.lines[0].unitStateAtRefund})`);
  await admin('PUT', `/api/admin/refund-lines/${r1.lines[0].id}/provider-credit`, { amountUsd: '5.90', note: 'unused: full credit' });
  log('admin recorded the provider credit: USD 5.90 (full)');
  order = await call('GET', `/api/website/orders/${order.orderNo}`);
  order.items[0].esims.forEach((e: any) => log('  ' + esimLine(e)));
  done();

  // ── 3 ──
  begin('3. Refund after 2 days of use');
  step.orders = [order.orderNo];
  const used = await deps.db.esimUnit.findUniqueOrThrow({ where: { id: thUnits[0].unitId } });
  const twoDaysAgo = new Date(Date.now() - 2 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  await call('POST', '/webhooks/provider', signed({ code: '0000', msg: 'success', timestamp: twoDaysAgo, data: { eventType: 5, businessType: 'ESIM', data: [{ orderNo: used.providerOrderNo, iccid: used.iccid, orderStatus: 'INUSE', statusChangeTime: twoDaysAgo }] } }));
  log('provider webhook: eSIM in use since 2 days ago');
  const r2 = await call('POST', `/api/website/orders/${order.orderNo}/refunds`, { requestId: `RF2-${run}`, unitIds: [used.id], reason: 'slow speed' });
  log(`refund ${r2.status} (in use: needs an admin), suggested RM ${(r2.lines[0].buyerRefundSen / 100).toFixed(2)} for ${7 - r2.lines[0].daysUsedAtRefund} unused of 7 days`);
  const r2a = await admin('POST', `/api/admin/refunds/${r2.id}/approve`, { lines: { [r2.lines[0].id]: '20.00' } });
  await admin('PUT', `/api/admin/refund-lines/${r2.lines[0].id}/provider-credit`, { amountUsd: '1.50', note: 'provider refunded 25%' });
  log(`admin approved RM ${(r2a.buyerRefundSen / 100).toFixed(2)} to the buyer; provider credited USD 1.50 of 5.90`);
  const p1 = await admin('GET', `/api/admin/orders/${order.orderNo}/profit`);
  log(`profit of ${order.orderNo}: RM ${p1.profit} on RM ${p1.buyerPaid} paid (${p1.marginPct}%)`);
  done();

  // ── 4 ──
  begin('4. Shopee order: UNPAID push, then READY_TO_SHIP pushed twice');
  const sn = `SN${run}`;
  step.orders = [`SHP-${sn}`];
  const base = { order_sn: sn, currency: 'MYR', create_time: Math.floor(Date.now() / 1000), update_time: 0, buyer_username: 'shopee_kl', total_amount: 61.44, item_list: [{ item_id: 1, item_name: 'SG', model_id: 2, model_sku: 'A-0058-ES-AU-ab2-D-5D/60D-Unlimited', model_quantity_purchased: 1, model_original_price: 61.44, model_discounted_price: 61.44 }] };
  const push = (n: number) => {
    const raw = JSON.stringify({ code: 3, shop_id: Number(config.shopee.shopId), timestamp: n, data: { ordersn: sn, update_time: n } });
    return call('POST', '/webhooks/shopee', raw, { authorization: signShopeePush(config.shopee.pushUrl, raw, config.shopee.partnerKey) });
  };
  const before = provider.esimsBought;
  shopee.orders.set(sn, { ...base, order_status: 'UNPAID' });
  await push(1);
  await admin('POST', '/api/admin/jobs/run');
  log(`after UNPAID: eSIMs bought ${provider.esimsBought - before}`);
  shopee.orders.set(sn, { ...base, order_status: 'READY_TO_SHIP', pay_time: Math.floor(Date.now() / 1000) });
  await push(2);
  await push(3);
  await admin('POST', '/api/admin/jobs/run');
  await issueAll();
  await admin('POST', '/api/admin/jobs/run');
  log(`after 2 × READY_TO_SHIP: eSIMs bought ${provider.esimsBought - before}`);
  const sp = await admin('GET', `/api/admin/orders/SHP-${sn}`);
  log(`Shopee order ${sp.orderNo}: ${sp.status}`);
  shopee.orders.set(sn, { ...base, order_status: 'COMPLETED' });
  shopee.escrows.set(sn, { order_sn: sn, order_income: { escrow_amount: 53.77 } });
  await push(4);
  await admin('POST', '/api/admin/jobs/run');
  const p2 = await admin('GET', `/api/admin/orders/SHP-${sn}/profit`);
  log(`order completed, Shopee escrow synced: profit RM ${p2.profit} (escrow ${p2.netRevenue} − eSIM ${p2.esimCost}), provisional: ${p2.provisional}`);
  done();

  // ── 5 ──
  begin('5. Admin changes a Shopee price');
  const listings = await admin('GET', '/api/admin/listings?channel=SHOPEE');
  const v = listings.flatMap((l: any) => l.variations).find((x: any) => x.sku === 'A-0021-ES-AU-T-ab2-7D/60D-10GB');
  await admin('PUT', `/api/admin/variations/${v.id}/price`, { price: '32.90' });
  await admin('POST', '/api/admin/jobs/run');
  log(`Thailand 10GB / 7 days set to RM 32.90, pushed to Shopee: ${JSON.stringify(shopee.priceUpdates.at(-1))}`);
  try {
    await admin('PUT', `/api/admin/variations/${v.id}/price`, { price: '1.00' });
  } catch (e) {
    log(`RM 1.00 refused: ${(e as Error).message.slice(0, 160)}…`);
  }
  await admin('PUT', `/api/admin/variations/${v.id}/price`, { price: null }); // back to default
  log('price set back to the default');
  done();

  // ── 6 ──
  begin('6. Report: daily profit by channel (today, Malaysia time)');
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  step.table = await admin('GET', `/api/admin/reports/profit?from=${today}&to=${today}`);
  done();

  return steps;
}
