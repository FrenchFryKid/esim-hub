/**
 * Shopee Open Platform v2 (https://open.shopee.com/developer-guide/4).
 * Only the calls this system needs. Built from the public docs, not run against a live shop.
 *
 *   Order push (code 3)  -> GET /api/v2/order/get_order_detail     (never trust the push body)
 *   Polling backstop     -> GET /api/v2/order/get_order_list        (update_time window)
 *   Profit               -> GET /api/v2/payment/get_escrow_detail   (order_income.escrow_amount)
 *   Price change         -> POST /api/v2/product/update_price
 *   Refunds              -> GET /api/v2/returns/get_return_detail   (+ get_return_list polling)
 *   Publishing           -> POST /api/v2/product/add_item, /api/v2/product/init_tier_variation
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ShopeeOrderItem {
  item_id: number;
  item_name: string;
  item_sku?: string;
  model_id: number;
  model_sku?: string;
  model_quantity_purchased: number;
  model_original_price: number;
  model_discounted_price: number;
  order_item_id?: number;
}

/** Subset of get_order_detail's order_list[]. */
export interface ShopeeOrder {
  order_sn: string;
  order_status: string; // UNPAID, READY_TO_SHIP, PROCESSED, SHIPPED, TO_CONFIRM_RECEIVE, COMPLETED, IN_CANCEL, CANCELLED, TO_RETURN
  currency: string;
  create_time: number; // unix seconds
  pay_time?: number;
  update_time: number;
  buyer_username?: string;
  total_amount: number;
  item_list: ShopeeOrderItem[];
}

/** Subset of get_escrow_detail. escrow_amount = what Shopee releases to us after all fees and refunds. */
export interface ShopeeEscrow {
  order_sn: string;
  order_income: {
    escrow_amount: number;
    buyer_total_amount?: number;
    commission_fee?: number;
    service_fee?: number;
    seller_transaction_fee?: number;
    seller_return_refund?: number;
  };
}

/** Subset of get_return_detail. */
export interface ShopeeReturn {
  return_sn: string;
  order_sn: string;
  status: string; // REQUESTED, ACCEPTED, CANCELLED, JUDGING, CLOSED, PROCESSING, SELLER_DISPUTE, REFUND_PAID
  reason?: string;
  refund_amount: number;
  create_time: number;
  item: { item_id: number; model_id: number; amount: number; item_price: number; variation_sku?: string }[];
}

export interface ShopeeApi {
  getOrderDetail(orderSn: string): Promise<ShopeeOrder>;
  getEscrowDetail(orderSn: string): Promise<ShopeeEscrow>;
  getReturnDetail(returnSn: string): Promise<ShopeeReturn>;
  updatePrice(itemId: string, prices: { model_id: string; original_price: number }[]): Promise<void>;
  publishListing(payload: ShopeeListingPayload): Promise<{ itemId: string; modelIds: Record<string, string> }>;
}

export interface ShopeeListingPayload {
  item: { item_name: string; description: string; original_price: number; item_sku: string; condition: 'NEW' };
  tier_variation: { name: string; option_list: { option: string }[] }[];
  model: { tier_index: number[]; original_price: number; model_sku: string; seller_stock: { stock: number }[] }[];
}

// ─── signing ────────────────────────────────────────────────────────────────

const hmacHex = (key: string, s: string) => createHmac('sha256', key).update(s, 'utf8').digest('hex');

/** Shop-level API sign: HMAC-SHA256(partner_key, partner_id + path + timestamp + access_token + shop_id). */
export function shopeeApiSign(p: { partnerId: string; path: string; timestamp: number; accessToken: string; shopId: string }, partnerKey: string): string {
  return hmacHex(partnerKey, `${p.partnerId}${p.path}${p.timestamp}${p.accessToken}${p.shopId}`);
}

/** Push signature: Authorization header = HMAC-SHA256(partner_key, push_url + "|" + raw_body). */
export function verifyShopeePush(pushUrl: string, rawBody: string, authorization: string | undefined, partnerKey: string): boolean {
  if (!authorization) return false;
  const expected = hmacHex(partnerKey, `${pushUrl}|${rawBody}`);
  return authorization.length === expected.length && timingSafeEqual(Buffer.from(authorization), Buffer.from(expected));
}

export function signShopeePush(pushUrl: string, rawBody: string, partnerKey: string): string {
  return hmacHex(partnerKey, `${pushUrl}|${rawBody}`);
}

// ─── HTTP client ────────────────────────────────────────────────────────────

export class HttpShopeeClient implements ShopeeApi {
  constructor(
    private readonly o: { baseUrl: string; partnerId: string; partnerKey: string; shopId: string; accessToken: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, params: Record<string, string | number> = {}, body?: unknown): Promise<T> {
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = shopeeApiSign({ partnerId: this.o.partnerId, path, timestamp, accessToken: this.o.accessToken, shopId: this.o.shopId }, this.o.partnerKey);
    const qs = new URLSearchParams({
      partner_id: this.o.partnerId,
      timestamp: String(timestamp),
      access_token: this.o.accessToken,
      shop_id: this.o.shopId,
      sign,
      ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
    });
    const res = await this.fetchImpl(`${this.o.baseUrl}${path}?${qs}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { error?: string; message?: string; response: T };
    if (!res.ok || json.error) throw new Error(`Shopee ${path}: ${json.error} ${json.message ?? ''}`);
    return json.response;
  }

  async getOrderDetail(orderSn: string) {
    const r = await this.call<{ order_list: ShopeeOrder[] }>('GET', '/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'buyer_username,pay_time,item_list,total_amount,currency',
    });
    if (!r.order_list[0]) throw new Error(`Shopee order ${orderSn} not found`);
    return r.order_list[0];
  }

  getEscrowDetail(orderSn: string) {
    return this.call<ShopeeEscrow>('GET', '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
  }

  getReturnDetail(returnSn: string) {
    return this.call<ShopeeReturn>('GET', '/api/v2/returns/get_return_detail', { return_sn: returnSn });
  }

  async updatePrice(itemId: string, prices: { model_id: string; original_price: number }[]) {
    await this.call('POST', '/api/v2/product/update_price', {}, {
      item_id: Number(itemId),
      price_list: prices.map((p) => ({ model_id: Number(p.model_id), original_price: p.original_price })),
    });
  }

  async publishListing(payload: ShopeeListingPayload) {
    const item = await this.call<{ item_id: number }>('POST', '/api/v2/product/add_item', {}, payload.item);
    const tiers = await this.call<{ model: { model_id: number; model_sku: string }[] }>('POST', '/api/v2/product/init_tier_variation', {}, {
      item_id: item.item_id,
      tier_variation: payload.tier_variation,
      model: payload.model,
    });
    return {
      itemId: String(item.item_id),
      modelIds: Object.fromEntries(tiers.model.map((m) => [m.model_sku, String(m.model_id)])),
    };
  }
}

// ─── Mock ───────────────────────────────────────────────────────────────────

export class MockShopeeClient implements ShopeeApi {
  orders = new Map<string, ShopeeOrder>();
  escrows = new Map<string, ShopeeEscrow>();
  returns = new Map<string, ShopeeReturn>();
  priceUpdates: { itemId: string; prices: { model_id: string; original_price: number }[] }[] = [];
  private seq = 100000;

  async getOrderDetail(orderSn: string) {
    const o = this.orders.get(orderSn);
    if (!o) throw new Error(`Shopee order ${orderSn} not found`);
    return structuredClone(o);
  }
  async getEscrowDetail(orderSn: string) {
    const e = this.escrows.get(orderSn);
    if (!e) throw new Error(`no escrow for ${orderSn}`);
    return structuredClone(e);
  }
  async getReturnDetail(returnSn: string) {
    const r = this.returns.get(returnSn);
    if (!r) throw new Error(`return ${returnSn} not found`);
    return structuredClone(r);
  }
  async updatePrice(itemId: string, prices: { model_id: string; original_price: number }[]) {
    this.priceUpdates.push({ itemId, prices });
  }
  async publishListing(payload: ShopeeListingPayload) {
    const itemId = String(++this.seq);
    return { itemId, modelIds: Object.fromEntries(payload.model.map((m) => [m.model_sku, String(++this.seq)])) };
  }
}
