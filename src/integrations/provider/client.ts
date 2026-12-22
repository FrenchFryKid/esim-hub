/**
 * eSIM provider API client (provider-api.md). Two implementations:
 *  - HttpProviderClient: the real API (token caching, envelope parsing, error classification)
 *  - MockProviderClient: in-memory, for tests, the demo and local development
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ProviderProductInfo } from '../../catalogue/normalize';

export interface ProviderEnvelope<T> {
  code: string;
  msg: string;
  subCode?: string;
  subMsg?: string;
  data: T;
}

export interface CreateOrderRequest {
  productCode: string;
  channelOrderNo: string;
  idempotencyKey: string;
  startDate?: string;
  email?: string;
}

export interface OrderInfo {
  orderNo: string;
  channelOrderNo: string;
  productCode: string;
  orderType?: string;
  orderStatus: string;
  profileStatus?: string;
  qrCode?: string;
  cardInfo?: { iccid: string; imsi?: string; msisdn?: string };
  latestActivationTime?: string;
  activatedStartTime?: string;
}

/**
 * How a failed call should be treated by the caller.
 *  - RETRY_SAME_KEY: we do not know whether the provider acted (timeout, 5xx, rate limit,
 *    "still processing"): retry later with the SAME idempotency key.
 *  - REJECTED: the provider definitely did not create an order. `retryable` says whether a later
 *    attempt can succeed (e.g. balance topped up) or not (product gone).
 */
export type ProviderErrorKind = 'RETRY_SAME_KEY' | 'REJECTED';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly code: string,
    readonly subCode?: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export interface ProviderApi {
  listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: ProviderProductInfo[] }>;
  createOrder(req: CreateOrderRequest): Promise<{ orderNo: string }>;
  findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<OrderInfo[]>;
}

/** Classifies an envelope error (§1 public codes, §5.1 subCodes). */
export function classifyError(code: string, subCode?: string, msg = ''): ProviderError {
  const text = `provider ${code}${subCode ? `/${subCode}` : ''}: ${msg}`;
  // Public codes that say nothing about whether the order was created -> same key again.
  if (['2000', '0429', '2003', '2004'].includes(code)) return new ProviderError(text, 'RETRY_SAME_KEY', code, subCode);
  if (code === '5000') {
    switch (subCode) {
      case '5000': // order with this idempotency key still processing
        return new ProviderError(text, 'RETRY_SAME_KEY', code, subCode);
      case '4010': // balance too low: rejected, but will work after a top-up
        return new ProviderError(text, 'REJECTED', code, subCode, true);
      case '4001': // product does not exist
      case '4002': // no longer on sale
      case '4009': // no price configured
      case '4013': // not visible / not on sale
      case '5013': // account currency not configured
      default:
        return new ProviderError(text, 'REJECTED', code, subCode, false);
    }
  }
  if (code === '1003' || code === '2001') return new ProviderError(text, 'REJECTED', code, subCode, false);
  // Unknown code: be safe, do not assume nothing happened.
  return new ProviderError(text, 'RETRY_SAME_KEY', code, subCode);
}

// ---------------------------------------------------------------------------------------

export class HttpProviderClient implements ProviderApi {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly opts: { baseUrl: string; accountId: string; secret: string; timeoutMs?: number },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async getToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.value;
    const res = await this.raw<{ accessToken: string; expires: number }>('/oauth/token', {
      accountId: this.opts.accountId,
      secret: this.opts.secret,
    });
    this.token = { value: res.accessToken, expiresAt: Date.now() + res.expires * 1000 };
    return this.token.value;
  }

  private async raw<T>(path: string, body: unknown, token?: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.opts.baseUrl + path, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch (e) {
      // Network error / timeout: we cannot know whether the provider processed it.
      throw new ProviderError(`provider request failed: ${(e as Error).message}`, 'RETRY_SAME_KEY', 'NETWORK');
    }
    if (!res.ok) throw new ProviderError(`provider HTTP ${res.status}`, 'RETRY_SAME_KEY', `HTTP${res.status}`);
    const env = (await res.json()) as ProviderEnvelope<T>;
    if (env.code !== '0000') throw classifyError(env.code, env.subCode, env.subMsg || env.msg);
    return env.data;
  }

  /** Authenticated call; renews the token once on 2003/2004. */
  private async call<T>(path: string, body: unknown): Promise<T> {
    try {
      return await this.raw<T>(path, body, await this.getToken());
    } catch (e) {
      if (e instanceof ProviderError && (e.code === '2003' || e.code === '2004')) {
        return this.raw<T>(path, body, await this.getToken(true));
      }
      throw e;
    }
  }

  listProducts(pageNum: number, pageSize: number) {
    return this.call<{ total: number; list: ProviderProductInfo[] }>('/eSIMApi/v2/products/list', {
      pageNum,
      pageSize,
    });
  }

  createOrder(req: CreateOrderRequest) {
    return this.call<{ orderNo: string }>('/eSIMApi/v2/order/create', req);
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }) {
    const data = await this.call<{ list: OrderInfo[] }>('/eSIMApi/v2/order/orders', q);
    return data.list;
  }
}

// ---------------------------------------------------------------------------------------

/**
 * In-memory provider. Behaves like the real one where it matters for us:
 *  - createOrder is idempotent on idempotencyKey (same key -> same orderNo, no new eSIM)
 *  - the eSIM is NOT returned by createOrder; call `issue()` / `fail()` to produce the
 *    eventType=1 webhook body, as the provider would POST it later.
 *  - `failNext` lets a test inject an error (e.g. a timeout) on the next createOrder call.
 */
export class MockProviderClient implements ProviderApi {
  readonly orders = new Map<string, { orderNo: string; req: CreateOrderRequest; calls: number }>();
  private seq = 0;
  private failures: ProviderError[] = [];

  constructor(private readonly products: ProviderProductInfo[]) {}

  static fromFile(path: string): MockProviderClient {
    const json = JSON.parse(readFileSync(path, 'utf8'));
    return new MockProviderClient(json.data.list);
  }

  failNext(...errors: ProviderError[]) {
    this.failures.push(...errors);
  }

  async listProducts(pageNum: number, pageSize: number) {
    if (pageNum < 1 || pageSize > 100) throw classifyError('1004');
    const start = (pageNum - 1) * pageSize;
    return { total: this.products.length, list: this.products.slice(start, start + pageSize) };
  }

  async createOrder(req: CreateOrderRequest) {
    const injected = this.failures.shift();
    if (injected) {
      // A timeout may still have reached the provider: record the order anyway, as a real
      // provider would have, to prove that the retry with the same key does not duplicate it.
      if (injected.kind === 'RETRY_SAME_KEY' && !this.orders.has(req.idempotencyKey)) {
        this.orders.set(req.idempotencyKey, { orderNo: this.nextOrderNo(), req, calls: 1 });
      }
      throw injected;
    }
    if (!this.products.some((p) => p.productCode === req.productCode)) throw classifyError('5000', '4001', 'Product does not exist');
    const existing = this.orders.get(req.idempotencyKey);
    if (existing) {
      existing.calls++;
      return { orderNo: existing.orderNo };
    }
    const orderNo = this.nextOrderNo();
    this.orders.set(req.idempotencyKey, { orderNo, req, calls: 1 });
    return { orderNo };
  }

  async findOrders(q: { orderNo?: string; channelOrderNo?: string }) {
    return [...this.orders.values()]
      .filter((o) => o.orderNo === q.orderNo || o.req.channelOrderNo === q.channelOrderNo)
      .map((o) => ({ orderNo: o.orderNo, channelOrderNo: o.req.channelOrderNo, productCode: o.req.productCode, orderStatus: 'NOTACTIVE' }));
  }

  /** Number of distinct eSIMs bought (what we would be charged for). */
  get esimsBought(): number {
    return this.orders.size;
  }

  private nextOrderNo() {
    this.seq++;
    return `PV${Date.now()}${String(this.seq).padStart(4, '0')}`;
  }

  /** Builds the unsigned eventType=1 success body for a create request. */
  issuedEvent(idempotencyKey: string, overrides: Partial<{ iccid: string; qrCode: string }> = {}) {
    const o = this.orders.get(idempotencyKey);
    if (!o) throw new Error(`mock provider: unknown idempotencyKey ${idempotencyKey}`);
    const n = String(this.seq).padStart(4, '0');
    const iccid = overrides.iccid ?? `8985200000${String(Math.abs(hash(idempotencyKey))).padStart(10, '0')}`.slice(0, 20);
    return {
      code: '0000',
      msg: 'success',
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey,
        orderInfo: {
          orderNo: o.orderNo,
          channelOrderNo: o.req.channelOrderNo,
          iccid,
          qrCode: overrides.qrCode ?? `LPA:1$rsp.provider.example$${randomUUID().replace(/-/g, '').toUpperCase()}`,
          imsi: `26003661512${n}`,
          msisdn: `83738${n}`,
          latestActivationTime: new Date(Date.now() + 60 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          createdTime: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          orderType: 'DAILY',
        },
      },
    };
  }

  /** Builds the unsigned eventType=1 failure body (e.g. 5044 no card available). */
  failedEvent(idempotencyKey: string, code = '5044', msg = 'no card available') {
    const o = this.orders.get(idempotencyKey);
    return {
      code,
      msg,
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey,
        orderInfo: { orderNo: o?.orderNo ?? '', channelOrderNo: o?.req.channelOrderNo ?? '' },
      },
    };
  }
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
