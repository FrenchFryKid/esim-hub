/**
 * Lazada Open Platform (https://open.lazada.com/apps/doc/api).
 * Only the calls this system needs. Built from the public docs, not run against a live seller.
 *
 *   Trade order push (message_type 0)  -> GET /order/get + /order/items/get
 *   Reverse order push (message_type 10) -> GET /order/reverse/return/detail/list
 *   Profit                             -> GET /finance/transaction/details/get (per trade_order_id)
 *   Price change                       -> POST /product/price_quantity/update
 *   Publishing                         -> POST /product/create
 *
 * Note: Lazada returns ONE order item per unit (quantity 2 = two order_item_ids). We keep that:
 * each Lazada order item becomes an OrderItem with quantity 1, which also makes partial refunds
 * map 1:1 to Lazada's reverse order lines.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface LazadaOrder {
  order_id: string;
  statuses: string[]; // unpaid, pending, packed, ready_to_ship, shipped, delivered, confirmed, canceled, returned ...
  created_at: string;
  updated_at: string;
  price: string; // "123.45"
  customer_first_name?: string;
}

export interface LazadaOrderItem {
  order_item_id: string;
  sku: string; // seller SKU
  sku_id?: string;
  item_price: string;
  paid_price: string;
  status: string;
}

/** One row of /finance/transaction/details/get. Amounts are signed MYR strings. */
export interface LazadaTransaction {
  transaction_number: string;
  transaction_type: string; // e.g. "Orders-Sales", "Orders-Marketing Fees", "Refunds-Claims" ...
  fee_name: string; // e.g. "Item Price Credit", "Commission", "Payment Fee", "Reversal Item Price"
  amount: string;
  order_no: string;
  orderItem_no?: string;
  transaction_date: string;
}

export interface LazadaReverseOrder {
  reverse_order_id: string;
  trade_order_id: string;
  request_type: string; // CANCEL / RETURN / ONLY_REFUND
  reverse_order_lines: {
    trade_order_line_id: string; // = order_item_id
    reverse_status: string; // REQUEST_INITIATE, REFUND_SUCCESS, REQUEST_CANCEL, REQUEST_REJECT ...
    refund_amount: number; // MYR, in sen (Lazada returns minor units here)
    reason_text?: string;
  }[];
  created_at: string;
}

export interface LazadaApi {
  getOrder(orderId: string): Promise<LazadaOrder>;
  getOrderItems(orderId: string): Promise<LazadaOrderItem[]>;
  getTransactions(orderId: string): Promise<LazadaTransaction[]>;
  getReverseOrder(reverseOrderId: string): Promise<LazadaReverseOrder>;
  updatePrice(skus: { itemId: string; skuId: string; sellerSku: string; price: string }[]): Promise<void>;
  publishListing(payload: LazadaListingPayload): Promise<{ itemId: string; skuIds: Record<string, string> }>;
}

export interface LazadaListingPayload {
  PrimaryCategory: string;
  Attributes: { name: string; description: string };
  variation: Record<string, { name: string; hasImage: boolean; customize: boolean; options: string[] }>;
  Skus: { SellerSku: string; price: string; quantity: string; saleProp: Record<string, string> }[];
}

// ─── signing ────────────────────────────────────────────────────────────────

/** API sign: uppercase HMAC-SHA256(app_secret, apiPath + concat(sorted(key + value))). */
export function lazadaSign(apiPath: string, params: Record<string, string>, appSecret: string): string {
  const base = apiPath + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha256', appSecret).update(base, 'utf8').digest('hex').toUpperCase();
}

/** Push signature: Authorization header = HMAC-SHA256(app_secret, app_key + raw_body), hex. */
export function signLazadaPush(appKey: string, rawBody: string, appSecret: string): string {
  return createHmac('sha256', appSecret).update(appKey + rawBody, 'utf8').digest('hex');
}

export function verifyLazadaPush(appKey: string, rawBody: string, authorization: string | undefined, appSecret: string): boolean {
  if (!authorization) return false;
  const expected = signLazadaPush(appKey, rawBody, appSecret);
  const given = authorization.toLowerCase();
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// ─── HTTP client ────────────────────────────────────────────────────────────

export class HttpLazadaClient implements LazadaApi {
  constructor(
    private readonly o: { baseUrl: string; appKey: string; appSecret: string; accessToken: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', apiPath: string, params: Record<string, string> = {}): Promise<T> {
    const all: Record<string, string> = {
      app_key: this.o.appKey,
      access_token: this.o.accessToken,
      timestamp: String(Date.now()),
      sign_method: 'sha256',
      ...params,
    };
    all.sign = lazadaSign(apiPath, all, this.o.appSecret);
    const qs = new URLSearchParams(all).toString();
    const res = await this.fetchImpl(method === 'GET' ? `${this.o.baseUrl}${apiPath}?${qs}` : `${this.o.baseUrl}${apiPath}`, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : undefined,
      body: method === 'POST' ? qs : undefined,
    });
    const json = (await res.json()) as { code: string; message?: string; data: T; result?: T };
    if (json.code !== '0') throw new Error(`Lazada ${apiPath}: ${json.code} ${json.message ?? ''}`);
    return (json.data ?? json.result) as T;
  }

  getOrder(orderId: string) {
    return this.call<LazadaOrder>('GET', '/order/get', { order_id: orderId });
  }

  getOrderItems(orderId: string) {
    return this.call<LazadaOrderItem[]>('GET', '/order/items/get', { order_id: orderId });
  }

  getTransactions(orderId: string) {
    const end = new Date();
    const start = new Date(end.getTime() - 90 * 86400_000);
    return this.call<LazadaTransaction[]>('GET', '/finance/transaction/details/get', {
      trade_order_id: orderId,
      start_time: start.toISOString().slice(0, 10),
      end_time: end.toISOString().slice(0, 10),
    });
  }

  getReverseOrder(reverseOrderId: string) {
    return this.call<LazadaReverseOrder>('GET', '/order/reverse/return/detail/list', { reverse_order_id: reverseOrderId });
  }

  async updatePrice(skus: { itemId: string; skuId: string; sellerSku: string; price: string }[]) {
    const xml =
      '<Request><Product><Skus>' +
      skus.map((s) => `<Sku><ItemId>${s.itemId}</ItemId><SkuId>${s.skuId}</SkuId><SellerSku>${escapeXml(s.sellerSku)}</SellerSku><Price>${s.price}</Price></Sku>`).join('') +
      '</Skus></Product></Request>';
    await this.call('POST', '/product/price_quantity/update', { payload: xml });
  }

  async publishListing(payload: LazadaListingPayload) {
    const r = await this.call<{ item_id: number; sku_list: { seller_sku: string; sku_id: number }[] }>('POST', '/product/create', {
      payload: JSON.stringify({ Request: { Product: payload } }),
    });
    return { itemId: String(r.item_id), skuIds: Object.fromEntries(r.sku_list.map((s) => [s.seller_sku, String(s.sku_id)])) };
  }
}

function escapeXml(s: string) {
  return s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);
}

// ─── Mock ───────────────────────────────────────────────────────────────────

export class MockLazadaClient implements LazadaApi {
  orders = new Map<string, { order: LazadaOrder; items: LazadaOrderItem[] }>();
  transactions = new Map<string, LazadaTransaction[]>();
  reverses = new Map<string, LazadaReverseOrder>();
  priceUpdates: { itemId: string; skuId: string; sellerSku: string; price: string }[][] = [];
  private seq = 500000;

  async getOrder(orderId: string) {
    const o = this.orders.get(orderId);
    if (!o) throw new Error(`Lazada order ${orderId} not found`);
    return structuredClone(o.order);
  }
  async getOrderItems(orderId: string) {
    const o = this.orders.get(orderId);
    if (!o) throw new Error(`Lazada order ${orderId} not found`);
    return structuredClone(o.items);
  }
  async getTransactions(orderId: string) {
    return structuredClone(this.transactions.get(orderId) ?? []);
  }
  async getReverseOrder(reverseOrderId: string) {
    const r = this.reverses.get(reverseOrderId);
    if (!r) throw new Error(`reverse order ${reverseOrderId} not found`);
    return structuredClone(r);
  }
  async updatePrice(skus: { itemId: string; skuId: string; sellerSku: string; price: string }[]) {
    this.priceUpdates.push(skus);
  }
  async publishListing(payload: LazadaListingPayload) {
    const itemId = String(++this.seq);
    return { itemId, skuIds: Object.fromEntries(payload.Skus.map((s) => [s.SellerSku, String(++this.seq)])) };
  }
}
