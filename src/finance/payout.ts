/**
 * Replaces the estimated marketplace payout with the channel's own figure.
 *
 *  Shopee  GET /api/v2/payment/get_escrow_detail -> order_income.escrow_amount
 *          = what Shopee releases to us for the order, after commission, service fee, transaction
 *            fee AND any buyer refund. One number, re-synced (replaced) until the order completes.
 *  Lazada  GET /finance/transaction/details/get?trade_order_id=...
 *          = one row per credit/debit (item price credit, commission, payment fee, reversal ...).
 *            Each row becomes its own ledger posting keyed by transaction_number.
 *
 * Because both figures already contain the buyer refund, the BUYER_REFUND estimates of the order are
 * dropped at the same time (Lazada: only once a reversal row has appeared).
 */
import type { Deps } from '../deps';
import { parseMoneyToMinor } from '../pricing/money';
import { dropEstimates, post } from './ledger';

export async function syncPayout(deps: Deps, payload: { orderId: string }): Promise<string> {
  const order = await deps.db.order.findUniqueOrThrow({ where: { id: payload.orderId } });
  if (order.channel === 'SHOPEE') {
    const escrow = await deps.shopee.getEscrowDetail(order.externalOrderId);
    const amountSen = Math.round(escrow.order_income.escrow_amount * 100);
    await deps.db.$transaction(async (tx) => {
      await dropEstimates(tx, order.id, ['CHANNEL_PAYOUT', 'BUYER_REFUND']);
      await post(
        tx,
        {
          orderId: order.id,
          type: 'CHANNEL_PAYOUT',
          amountSen,
          source: 'Shopee get_escrow_detail: order_income.escrow_amount (net of Shopee fees and refunds)',
          externalRef: `SHOPEE_ESCROW:${order.externalOrderId}`,
          occurredAt: deps.now(),
        },
        true,
      );
    });
    return `escrow ${amountSen} sen`;
  }
  if (order.channel === 'LAZADA') {
    const txns = await deps.lazada.getTransactions(order.externalOrderId);
    if (txns.length === 0) return 'no transactions yet';
    const hasReversal = txns.some((t) => /reversal|refund/i.test(`${t.fee_name} ${t.transaction_type}`));
    await deps.db.$transaction(async (tx) => {
      await dropEstimates(tx, order.id, hasReversal ? ['CHANNEL_PAYOUT', 'BUYER_REFUND'] : ['CHANNEL_PAYOUT']);
      for (const t of txns) {
        await post(tx, {
          orderId: order.id,
          type: 'CHANNEL_PAYOUT',
          amountSen: parseMoneyToMinor(t.amount),
          source: `Lazada finance transaction: ${t.transaction_type} / ${t.fee_name}`,
          externalRef: `LAZADA_TXN:${t.transaction_number}`,
          occurredAt: new Date(t.transaction_date),
        });
      }
    });
    return `${txns.length} Lazada transaction(s)`;
  }
  return 'website payouts are final at payment';
}
