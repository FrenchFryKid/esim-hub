import type { EsimStatus, OrderStatus } from '@prisma/client';
import type { Db } from '../db';

const IN_FLIGHT: EsimStatus[] = ['PENDING', 'PURCHASING', 'AWAITING_ISSUE', 'ISSUED'];

/**
 * Derives the order status from its units. Called after every unit transition, in the same
 * transaction.
 *  - all units refunded and none ever issued         -> CANCELLED
 *  - any (non-refunded) unit still being bought/sent -> PROCESSING
 *  - otherwise                                       -> COMPLETED / PARTIALLY_FAILED / FAILED
 */
export function deriveOrderStatus(current: OrderStatus, units: { status: EsimStatus; issuedAt: Date | null }[]): OrderStatus {
  if (units.length === 0) return current;
  const live = units.filter((u) => u.status !== 'CANCELLED' && u.status !== 'REVOKED');
  if (live.length === 0) return units.some((u) => u.issuedAt) ? 'COMPLETED' : 'CANCELLED';
  if (live.some((u) => IN_FLIGHT.includes(u.status))) return 'PROCESSING';
  const failed = live.filter((u) => u.status === 'FAILED').length;
  if (failed === 0) return 'COMPLETED';
  return failed === live.length ? 'FAILED' : 'PARTIALLY_FAILED';
}

export async function refreshOrderStatus(db: Db, orderId: string): Promise<OrderStatus> {
  const order = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { units: { select: { status: true, issuedAt: true } } } } },
  });
  if (order.status === 'AWAITING_PAYMENT') return order.status;
  const next = deriveOrderStatus(order.status, order.items.flatMap((i) => i.units));
  if (next !== order.status) await db.order.update({ where: { id: orderId }, data: { status: next } });
  return next;
}
