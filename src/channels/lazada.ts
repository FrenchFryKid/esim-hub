/**
 * Lazada order & refund intake.
 *
 * Push + poll, like Shopee: Lazada pushes trade order changes (message_type 0) and reverse order
 * changes (message_type 10) to POST /webhooks/lazada. We re-read the order / reverse order from the
 * API and ingest that. A poller (/orders/get by update_after) covers lost pushes.
 */
import type { Deps } from '../deps';
import { enqueue } from '../jobs/outbox';
import { dedupeKeyOf, markFailed, markProcessed, recordInbound } from '../jobs/inbound';
import { LazadaOrder, LazadaOrderItem, verifyLazadaPush } from '../integrations/lazada/client';
import { IncomingOrder, ingestOrder } from '../orders/ingest';
import { parseMoneyToMinor } from '../pricing/money';
import { createRefund, Decision } from '../refunds/service';
import { config } from '../config';
import { refundCancelledOrder, shopFor } from './common';

export function lazadaState(statuses: string[]): IncomingOrder['state'] {
  if (statuses.includes('unpaid')) return 'AWAITING_PAYMENT';
  if (statuses.length > 0 && statuses.every((s) => s === 'canceled')) return 'CANCELLED';
  return 'PAID'; // pending (paid, to fulfil), packed, ready_to_ship, shipped, delivered, confirmed ...
}

export function mapLazadaOrder(shopId: string, o: LazadaOrder, items: LazadaOrderItem[]): IncomingOrder {
  return {
    shopId,
    channel: 'LAZADA',
    externalOrderId: String(o.order_id),
    channelStatus: o.statuses.join(','),
    state: lazadaState(o.statuses),
    buyerName: o.customer_first_name ?? null,
    buyerEmail: null,
    placedAt: new Date(o.created_at),
    paidAt: lazadaState(o.statuses) === 'PAID' ? new Date(o.updated_at) : null,
    // Lazada has one order item per unit: keep it that way (quantity 1 each).
    items: items.map((i) => ({ externalLineId: String(i.order_item_id), sellerSku: i.sku, quantity: 1, unitPriceSen: parseMoneyToMinor(i.paid_price) })),
    raw: { order: o, items },
  };
}

export async function syncLazadaOrder(deps: Deps, orderId: string) {
  const shop = await shopFor(deps, 'LAZADA');
  const [order, items] = await Promise.all([deps.lazada.getOrder(orderId), deps.lazada.getOrderItems(orderId)]);
  const r = await ingestOrder(deps, mapLazadaOrder(shop.id, order, items));
  if (r.needsCancellation) await refundCancelledOrder(deps, r.orderId, 'LAZADA');
  if (order.statuses.some((s) => s === 'delivered' || s === 'confirmed')) await enqueue(deps.db, 'SYNC_PAYOUT', r.orderId, { orderId: r.orderId }, new Date(deps.now().getTime() + 86400_000));
  return r;
}

export function lazadaReverseDecision(statuses: string[]): Decision {
  if (statuses.every((s) => s === 'REFUND_SUCCESS' || s === 'REFUND_PAID')) return 'APPROVE';
  if (statuses.every((s) => /CANCEL|REJECT/.test(s))) return 'REJECT';
  return 'REQUEST';
}

export async function syncLazadaReverse(deps: Deps, reverseOrderId: string) {
  const shop = await shopFor(deps, 'LAZADA');
  const rev = await deps.lazada.getReverseOrder(reverseOrderId);
  const order = await deps.db.order.findUnique({ where: { shopId_externalOrderId: { shopId: shop.id, externalOrderId: String(rev.trade_order_id) } }, include: { items: true } });
  if (!order) throw new Error(`reverse order ${reverseOrderId} for unknown order ${rev.trade_order_id}`);
  const quantities = rev.reverse_order_lines.map((l) => {
    const item = order.items.find((i) => i.externalLineId === String(l.trade_order_line_id));
    if (!item) throw new Error(`reverse line ${l.trade_order_line_id} not on order ${order.orderNo}`);
    return { orderItemId: item.id, quantity: 1 };
  });
  return createRefund(deps, {
    orderId: order.id,
    source: 'LAZADA',
    externalRefundId: String(rev.reverse_order_id),
    reason: rev.reverse_order_lines[0]?.reason_text ?? rev.request_type,
    requestedAt: new Date(rev.created_at),
    quantities,
    buyerRefundSen: rev.reverse_order_lines.reduce((s, l) => s + l.refund_amount, 0),
    decision: lazadaReverseDecision(rev.reverse_order_lines.map((l) => l.reverse_status)),
  });
}

/** POST /webhooks/lazada */
export async function receiveLazadaPush(deps: Deps, rawBody: string, authorization: string | undefined) {
  const valid = verifyLazadaPush(config.lazada.appKey, rawBody, authorization, config.lazada.appSecret);
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { status: 400, outcome: 'malformed' };
  }
  const { event, alreadyProcessed } = await recordInbound(deps.db, {
    source: 'LAZADA',
    eventType: String(body.message_type),
    dedupeKey: dedupeKeyOf('LAZADA', rawBody),
    payload: rawBody,
    signatureValid: valid,
  });
  if (!valid) {
    await markProcessed(deps.db, event.id, 'rejected: bad signature');
    return { status: 401, outcome: 'bad signature' };
  }
  if (alreadyProcessed) return { status: 200, outcome: 'duplicate delivery' };
  try {
    let outcome = `ignored message_type ${body.message_type}`;
    if (body.message_type === 0 && body.data?.trade_order_id) {
      const r = await syncLazadaOrder(deps, String(body.data.trade_order_id));
      outcome = `order ${r.orderNo}: ${r.created ? 'created' : 'updated'}, ${r.unitsCreated} unit(s) created`;
    } else if (body.message_type === 10 && body.data?.reverse_order_id) {
      const r = await syncLazadaReverse(deps, String(body.data.reverse_order_id));
      outcome = `refund ${r.id}: ${r.status}`;
    }
    await markProcessed(deps.db, event.id, outcome);
    return { status: 200, outcome };
  } catch (e) {
    await markFailed(deps.db, event.id, (e as Error).message);
    return { status: 500, outcome: (e as Error).message };
  }
}
