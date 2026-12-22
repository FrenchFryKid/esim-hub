/**
 * Our website. It calls us synchronously:
 *   POST /api/website/orders              after the buyer has paid (idempotent on websiteOrderId)
 *   POST /api/website/orders/:no/refunds  buyer asks for a refund (idempotent on requestId)
 * Prices are computed here, never taken from the request; the amount the gateway captured must match.
 */
import type { Deps } from '../deps';
import { ingestOrder } from '../orders/ingest';
import { parseMoneyToMinor } from '../pricing/money';
import { effectivePriceSen, getPricing } from '../pricing/service';
import { createRefund } from '../refunds/service';
import { shopFor } from './common';

export interface WebsiteOrderInput {
  websiteOrderId: string;
  buyer: { name?: string; email: string };
  items: { sku: string; quantity: number }[];
  amountPaid: string; // "123.45" MYR, as captured by the payment gateway
  paidAt?: string;
}

export class PriceMismatchError extends Error {}

export async function placeWebsiteOrder(deps: Pick<Deps, 'db' | 'now'>, input: WebsiteOrderInput) {
  const shop = await shopFor(deps, 'WEBSITE');
  const existing = await deps.db.order.findUnique({ where: { shopId_externalOrderId: { shopId: shop.id, externalOrderId: input.websiteOrderId } } });
  if (existing) return { orderId: existing.id, orderNo: existing.orderNo, created: false };

  const cfg = await getPricing(deps.db);
  const variations = await deps.db.listingVariation.findMany({
    where: { shopId: shop.id, sellerSku: { in: input.items.map((i) => i.sku) }, active: true },
    include: { product: true },
  });
  const bySku = new Map(variations.map((v) => [v.sellerSku, v]));
  const items = input.items.map((i, idx) => {
    const v = bySku.get(i.sku);
    if (!v || !v.product.onSale) throw new PriceMismatchError(`SKU ${i.sku} is not for sale`);
    return { externalLineId: String(idx + 1), sellerSku: i.sku, quantity: i.quantity, unitPriceSen: effectivePriceSen(v, v.product.netPriceUsdCents, cfg) };
  });
  const expected = items.reduce((s, i) => s + i.unitPriceSen * i.quantity, 0);
  const paid = parseMoneyToMinor(input.amountPaid);
  if (paid !== expected) throw new PriceMismatchError(`amount paid ${input.amountPaid} does not match the order total ${(expected / 100).toFixed(2)}`);

  const r = await ingestOrder(deps, {
    shopId: shop.id,
    channel: 'WEBSITE',
    externalOrderId: input.websiteOrderId,
    channelStatus: 'PAID',
    state: 'PAID',
    buyerName: input.buyer.name,
    buyerEmail: input.buyer.email,
    placedAt: input.paidAt ? new Date(input.paidAt) : deps.now(),
    paidAt: input.paidAt ? new Date(input.paidAt) : deps.now(),
    items,
    raw: input,
  });
  return { orderId: r.orderId, orderNo: r.orderNo, created: r.created };
}

export async function requestWebsiteRefund(
  deps: Pick<Deps, 'db' | 'now'>,
  orderNo: string,
  input: { requestId: string; unitIds?: string[]; reason?: string },
) {
  const order = await deps.db.order.findUniqueOrThrow({ where: { orderNo } });
  if (order.channel !== 'WEBSITE') throw new Error('not a website order');
  // AUTO: approved at once if no chosen eSIM was activated (case 1); otherwise an admin decides the amount.
  return createRefund(deps, {
    orderId: order.id,
    source: 'WEBSITE',
    externalRefundId: input.requestId,
    reason: input.reason,
    unitIds: input.unitIds,
    decision: 'AUTO',
  });
}
