/**
 * Profit of one order = SUM of its ledger postings (all MYR, sen).
 *
 *   + CHANNEL_PAYOUT   what the channel pays us        (Shopee escrow / Lazada finance rows / website capture)
 *   − PAYMENT_FEE      website gateway fee              (marketplace fees are inside their payout figure)
 *   − BUYER_REFUND     paid back to the buyer           (website; marketplace refunds are inside their payout)
 *   − ESIM_COST        provider netPrice × FX at issue  (only for eSIMs actually issued)
 *   + PROVIDER_CREDIT  provider credit for refunds      (keyed in by an admin, same FX as the cost)
 *
 * `provisional` is true while any figure is still an estimate (marketplace payout not synced yet).
 */
import type { LedgerType } from '@prisma/client';
import type { Db } from '../db';
import { formatSen } from '../pricing/money';

export async function orderProfit(db: Db, orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { ledger: { orderBy: { occurredAt: 'asc' } } } });
  const byType = (t: LedgerType) => order.ledger.filter((e) => e.type === t).reduce((s, e) => s + e.amountSen, 0);
  const profitSen = order.ledger.reduce((s, e) => s + e.amountSen, 0);
  const revenueSen = byType('CHANNEL_PAYOUT') + byType('PAYMENT_FEE') + byType('BUYER_REFUND');
  return {
    orderNo: order.orderNo,
    channel: order.channel,
    currency: 'MYR',
    buyerPaid: formatSen(order.itemsTotalSen),
    netRevenue: formatSen(revenueSen),
    esimCost: formatSen(byType('ESIM_COST')),
    providerCredits: formatSen(byType('PROVIDER_CREDIT')),
    profit: formatSen(profitSen),
    profitSen,
    marginPct: order.itemsTotalSen ? Math.round((profitSen / order.itemsTotalSen) * 1000) / 10 : null,
    provisional: order.ledger.some((e) => e.estimated),
    entries: order.ledger.map((e) => ({
      type: e.type,
      amount: formatSen(e.amountSen),
      original: e.originalCurrency === 'MYR' ? undefined : `${e.originalCurrency} ${formatSen(e.originalMinor)} @ ${e.fxRate}`,
      estimated: e.estimated,
      source: e.source,
      at: e.occurredAt,
    })),
  };
}
