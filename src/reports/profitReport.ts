/**
 * Report: daily profit by channel, with refund rate.
 *
 * Why this one: it answers the two questions that decide what we do next.
 *  - Is each channel actually profitable after its fees, eSIM costs and refunds? Marketplace fees
 *    differ (and we price the same product differently per channel), so the margin per channel
 *    tells us where to push volume and where to raise prices.
 *  - Are refunds eating the margin? The refund rate and the provider-credit recovery sit next to
 *    the profit they affect, so a bad product or channel shows up the same day.
 *
 * Days are Malaysia time (UTC+8), by the date the order was placed. Amounts in MYR.
 * Built in application code over the ledger for clarity; in production this would be one SQL
 * GROUP BY (or a materialised view) over LedgerEntry ⋈ Order.
 */
import type { Channel } from '@prisma/client';
import type { Db } from '../db';
import { formatSen } from '../pricing/money';

const MYT_OFFSET_MS = 8 * 3600_000;
const mytDay = (d: Date) => new Date(d.getTime() + MYT_OFFSET_MS).toISOString().slice(0, 10);

export interface ProfitRow {
  day: string;
  channel: Channel;
  orders: number;
  esimsSold: number;
  esimsRefunded: number;
  refundRatePct: number;
  buyerPaid: string;
  netRevenue: string;
  esimCost: string;
  providerCredits: string;
  profit: string;
  marginPct: number | null;
  provisional: boolean;
}

export async function profitByDayAndChannel(db: Db, from: Date, to: Date): Promise<ProfitRow[]> {
  const orders = await db.order.findMany({
    where: { placedAt: { gte: from, lt: to }, status: { not: 'AWAITING_PAYMENT' } },
    include: { ledger: true, items: { include: { units: { select: { status: true, issuedAt: true } } } } },
  });

  type Acc = { orders: number; sold: number; refunded: number; paid: number; revenue: number; cost: number; credits: number; profit: number; provisional: boolean };
  const acc = new Map<string, Acc>();
  for (const o of orders) {
    const key = `${mytDay(o.placedAt)}|${o.channel}`;
    const a = acc.get(key) ?? { orders: 0, sold: 0, refunded: 0, paid: 0, revenue: 0, cost: 0, credits: 0, profit: 0, provisional: false };
    a.orders++;
    const units = o.items.flatMap((i) => i.units);
    // Sold = every unit the buyer paid for except those we failed to buy; refunded ones count as sold-then-refunded.
    a.sold += units.filter((u) => u.status !== 'FAILED').length;
    a.refunded += units.filter((u) => u.status === 'REVOKED' || u.status === 'CANCELLED').length;
    a.paid += o.itemsTotalSen;
    for (const e of o.ledger) {
      a.profit += e.amountSen;
      if (e.type === 'ESIM_COST') a.cost += e.amountSen;
      else if (e.type === 'PROVIDER_CREDIT') a.credits += e.amountSen;
      else a.revenue += e.amountSen;
      if (e.estimated) a.provisional = true;
    }
    acc.set(key, a);
  }

  return [...acc.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, a]) => {
      const [day, channel] = key.split('|');
      return {
        day,
        channel: channel as Channel,
        orders: a.orders,
        esimsSold: a.sold,
        esimsRefunded: a.refunded,
        refundRatePct: a.sold ? Math.round((a.refunded / a.sold) * 1000) / 10 : 0,
        buyerPaid: formatSen(a.paid),
        netRevenue: formatSen(a.revenue),
        esimCost: formatSen(a.cost),
        providerCredits: formatSen(a.credits),
        profit: formatSen(a.profit),
        marginPct: a.paid ? Math.round((a.profit / a.paid) * 1000) / 10 : null,
        provisional: a.provisional,
      };
    });
}
