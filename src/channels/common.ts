import type { Channel } from '@prisma/client';
import type { Deps } from '../deps';
import { createRefund } from '../refunds/service';

export async function shopFor(deps: Pick<Deps, 'db'>, channel: Channel) {
  const shop = await deps.db.shop.findFirst({ where: { channel } });
  if (!shop) throw new Error(`no ${channel} shop configured (run the seed)`);
  return shop;
}

/**
 * The channel cancelled a paid order (e.g. Shopee CANCELLED after the buyer's cancel request was
 * accepted, Lazada "canceled"). The platform refunds the buyer in full, so for us this is a refund of
 * every eSIM not yet refunded, already decided.
 */
export async function refundCancelledOrder(deps: Pick<Deps, 'db' | 'now'>, orderId: string, source: Channel) {
  const order = await deps.db.order.findUniqueOrThrow({ where: { id: orderId } });
  const refunded = (await deps.db.refund.aggregate({ where: { orderId, status: { in: ['APPROVED', 'COMPLETED'] } }, _sum: { buyerRefundSen: true } }))._sum.buyerRefundSen ?? 0;
  const open = await deps.db.esimUnit.count({ where: { orderItem: { orderId }, refundLines: { none: { activeUnitId: { not: null } } } } });
  if (open === 0) return null;
  return createRefund(deps, {
    orderId,
    source,
    externalRefundId: 'ORDER_CANCELLED',
    reason: `order cancelled on ${source}`,
    buyerRefundSen: order.itemsTotalSen - refunded,
    decision: 'APPROVE',
  });
}
