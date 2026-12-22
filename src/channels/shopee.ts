/**
 * Shopee order & refund intake.
 *
 * Push + poll: Shopee pushes order status changes (push code 3, order_status_push) to
 * POST /webhooks/shopee. The push only tells us WHICH order changed; we always re-read it with
 * get_order_detail and ingest that, so a push that is duplicated, reordered or stale does no harm.
 * Pushes can be lost, so a poller (get_order_list by update_time, every few minutes) feeds the same
 * syncShopeeOrder(). Returns are polled (get_return_list) and fed to syncShopeeReturn().
 */
import type { Deps } from '../deps';
import { enqueue } from '../jobs/outbox';
import { dedupeKeyOf, markFailed, markProcessed, recordInbound } from '../jobs/inbound';
import { ShopeeOrder, verifyShopeePush } from '../integrations/shopee/client';
import { IncomingOrder, ingestOrder } from '../orders/ingest';
import { createRefund, Decision } from '../refunds/service';
import { config } from '../config';
import { refundCancelledOrder, shopFor } from './common';

/** Only paid orders are fulfilled. UNPAID must never trigger an eSIM purchase. */
export function shopeeState(status: string): IncomingOrder['state'] {
  if (status === 'UNPAID') return 'AWAITING_PAYMENT';
  if (status === 'CANCELLED') return 'CANCELLED';
  return 'PAID'; // READY_TO_SHIP, PROCESSED, SHIPPED, TO_CONFIRM_RECEIVE, COMPLETED, IN_CANCEL, TO_RETURN ...
}

export function mapShopeeOrder(shopId: string, o: ShopeeOrder): IncomingOrder {
  return {
    shopId,
    channel: 'SHOPEE',
    externalOrderId: o.order_sn,
    channelStatus: o.order_status,
    state: shopeeState(o.order_status),
    buyerName: o.buyer_username ?? null,
    buyerEmail: null, // Shopee does not share it: the eSIM goes out through Shopee chat
    placedAt: new Date(o.create_time * 1000),
    paidAt: o.pay_time ? new Date(o.pay_time * 1000) : null,
    items: o.item_list.map((i, idx, all) => {
      // Lines are keyed by item:model, which is also how get_return_detail names them. The rare second
      // line of the same model (e.g. a bundle deal) gets a suffix.
      const key = `${i.item_id}:${i.model_id}`;
      const dupes = all.slice(0, idx).filter((x) => `${x.item_id}:${x.model_id}` === key).length;
      return {
        externalLineId: dupes ? `${key}#${dupes + 1}` : key,
        sellerSku: i.model_sku || i.item_sku || '',
        quantity: i.model_quantity_purchased,
        unitPriceSen: Math.round(i.model_discounted_price * 100),
      };
    }),
    raw: o,
  };
}

export async function syncShopeeOrder(deps: Deps, orderSn: string) {
  const shop = await shopFor(deps, 'SHOPEE');
  const detail = await deps.shopee.getOrderDetail(orderSn);
  const r = await ingestOrder(deps, mapShopeeOrder(shop.id, detail));
  if (r.needsCancellation) await refundCancelledOrder(deps, r.orderId, 'SHOPEE');
  // Escrow is final once the order completes: fetch the real payout.
  if (detail.order_status === 'COMPLETED') await enqueue(deps.db, 'SYNC_PAYOUT', r.orderId, { orderId: r.orderId }, deps.now());
  return r;
}

export function shopeeReturnDecision(status: string): Decision {
  if (status === 'REFUND_PAID' || status === 'ACCEPTED') return 'APPROVE';
  if (status === 'CANCELLED' || status === 'CLOSED') return 'REJECT';
  return 'REQUEST'; // REQUESTED, PROCESSING, JUDGING, SELLER_DISPUTE: Shopee has not decided yet
}

export async function syncShopeeReturn(deps: Deps, returnSn: string) {
  const shop = await shopFor(deps, 'SHOPEE');
  const ret = await deps.shopee.getReturnDetail(returnSn);
  const order = await deps.db.order.findUnique({ where: { shopId_externalOrderId: { shopId: shop.id, externalOrderId: ret.order_sn } }, include: { items: true } });
  if (!order) throw new Error(`return ${returnSn} for unknown order ${ret.order_sn}`);
  const quantities = ret.item.map((it) => {
    const key = `${it.item_id}:${it.model_id}`;
    const line = order.items.find((l) => l.externalLineId === key || l.externalLineId.startsWith(`${key}#`));
    if (!line) throw new Error(`return ${returnSn}: item ${it.item_id}/${it.model_id} not on the order`);
    return { orderItemId: line.id, quantity: it.amount };
  });
  return createRefund(deps, {
    orderId: order.id,
    source: 'SHOPEE',
    externalRefundId: ret.return_sn,
    reason: ret.reason,
    requestedAt: new Date(ret.create_time * 1000),
    quantities,
    buyerRefundSen: Math.round(ret.refund_amount * 100),
    decision: shopeeReturnDecision(ret.status),
  });
}

/** POST /webhooks/shopee. Shopee expects HTTP 200 with an empty body quickly. */
export async function receiveShopeePush(deps: Deps, rawBody: string, authorization: string | undefined) {
  const valid = verifyShopeePush(config.shopee.pushUrl, rawBody, authorization, config.shopee.partnerKey);
  let body: any;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { status: 400, outcome: 'malformed' };
  }
  const { event, alreadyProcessed } = await recordInbound(deps.db, {
    source: 'SHOPEE',
    eventType: String(body.code),
    dedupeKey: dedupeKeyOf('SHOPEE', rawBody),
    payload: rawBody,
    signatureValid: valid,
  });
  if (!valid) {
    await markProcessed(deps.db, event.id, 'rejected: bad signature');
    return { status: 401, outcome: 'bad signature' };
  }
  if (alreadyProcessed) return { status: 200, outcome: 'duplicate delivery' };
  try {
    let outcome = `ignored push code ${body.code}`;
    if (body.code === 3 && body.data?.ordersn) {
      const r = await syncShopeeOrder(deps, body.data.ordersn);
      outcome = `order ${r.orderNo}: ${r.created ? 'created' : 'updated'}, ${r.unitsCreated} unit(s) created`;
    }
    await markProcessed(deps.db, event.id, outcome);
    return { status: 200, outcome };
  } catch (e) {
    await markFailed(deps.db, event.id, (e as Error).message);
    return { status: 500, outcome: (e as Error).message };
  }
}
