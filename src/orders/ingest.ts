/**
 * Order intake, shared by all channels. Channel adapters (website API, Shopee, Lazada) turn
 * their payloads into an IncomingOrder and call ingestOrder().
 *
 * Idempotency
 *  - Order:  UNIQUE(shopId, externalOrderId). The same order arriving twice (push + poll, retry,
 *            duplicate push) updates the one row.
 *  - Units:  created once, when the order first becomes PAID; UNIQUE(orderItemId, unitIndex).
 *            Re-ingesting never adds units, so it can never cause another eSIM purchase.
 *  - Ledger: payout postings keyed by order id (UNIQUE externalRef).
 * A concurrent duplicate that loses the UNIQUE race is retried and then takes the "existing" path.
 */
import type { Channel } from '@prisma/client';
import { config } from '../config';
import { isUniqueViolation, Tx } from '../db';
import type { Deps } from '../deps';
import { post } from '../finance/ledger';
import { refreshOrderStatus } from './status';

export interface IncomingOrderItem {
  externalLineId: string;
  sellerSku: string;
  quantity: number;
  unitPriceSen: number;
}

export interface IncomingOrder {
  shopId: string;
  channel: Channel;
  externalOrderId: string;
  channelStatus: string;
  /** Our reading of the channel status: only PAID orders are fulfilled. */
  state: 'AWAITING_PAYMENT' | 'PAID' | 'CANCELLED';
  buyerName?: string | null;
  buyerEmail?: string | null;
  placedAt: Date;
  paidAt?: Date | null;
  items: IncomingOrderItem[];
  raw?: unknown;
}

export class UnknownSkuError extends Error {}

const PREFIX: Record<Channel, string> = { WEBSITE: 'WEB', SHOPEE: 'SHP', LAZADA: 'LZD' };

export interface IngestResult {
  orderId: string;
  orderNo: string;
  created: boolean;
  unitsCreated: number;
  /** The channel says the order is cancelled and it has units: the caller must run the cancellation refund. */
  needsCancellation: boolean;
}

export async function ingestOrder(deps: Pick<Deps, 'db' | 'now'>, incoming: IncomingOrder): Promise<IngestResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await deps.db.$transaction((tx) => ingestTx(tx, deps.now(), incoming));
    } catch (e) {
      if (isUniqueViolation(e) && attempt < 2) continue; // lost a race with a duplicate: retry as "existing"
      throw e;
    }
  }
}

async function ingestTx(tx: Tx, now: Date, o: IncomingOrder): Promise<IngestResult> {
  let order = await tx.order.findUnique({
    where: { shopId_externalOrderId: { shopId: o.shopId, externalOrderId: o.externalOrderId } },
    include: { items: { include: { units: { select: { id: true } } } } },
  });
  let created = false;

  if (!order) {
    if (o.items.length === 0) throw new Error(`order ${o.externalOrderId} has no items`);
    const skus = [...new Set(o.items.map((i) => i.sellerSku))];
    const variations = await tx.listingVariation.findMany({ where: { shopId: o.shopId, sellerSku: { in: skus } } });
    const bySku = new Map(variations.map((v) => [v.sellerSku, v]));
    const missing = skus.filter((s) => !bySku.has(s));
    if (missing.length) throw new UnknownSkuError(`unknown SKU(s) on shop ${o.shopId}: ${missing.join(', ')}`);
    for (const i of o.items) {
      if (!Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 50) throw new Error(`invalid quantity ${i.quantity}`);
    }

    order = await tx.order.create({
      data: {
        orderNo: `${PREFIX[o.channel]}-${o.externalOrderId}`.slice(0, 80),
        shopId: o.shopId,
        channel: o.channel,
        externalOrderId: o.externalOrderId,
        channelStatus: o.channelStatus,
        status: o.state === 'PAID' ? 'PROCESSING' : o.state === 'CANCELLED' ? 'CANCELLED' : 'AWAITING_PAYMENT',
        buyerName: o.buyerName ?? null,
        buyerEmail: o.buyerEmail ?? null,
        itemsTotalSen: o.items.reduce((s, i) => s + i.unitPriceSen * i.quantity, 0),
        placedAt: o.placedAt,
        paidAt: o.paidAt ?? null,
        raw: o.raw ? JSON.stringify(o.raw) : null,
        items: {
          create: o.items.map((i, idx) => ({
            lineNo: idx + 1,
            externalLineId: i.externalLineId,
            variationId: bySku.get(i.sellerSku)!.id,
            productCode: bySku.get(i.sellerSku)!.productCode,
            quantity: i.quantity,
            unitPriceSen: i.unitPriceSen,
          })),
        },
      },
      include: { items: { include: { units: { select: { id: true } } } } },
    });
    created = true;
  } else {
    await tx.order.update({
      where: { id: order.id },
      data: {
        channelStatus: o.channelStatus,
        paidAt: order.paidAt ?? o.paidAt ?? null,
        buyerEmail: order.buyerEmail ?? o.buyerEmail ?? null,
        raw: o.raw ? JSON.stringify(o.raw) : order.raw,
        // Paid after we first saw it unpaid
        ...(order.status === 'AWAITING_PAYMENT' && o.state === 'PAID' ? { status: 'PROCESSING' as const } : {}),
        ...(order.status === 'AWAITING_PAYMENT' && o.state === 'CANCELLED' ? { status: 'CANCELLED' as const } : {}),
      },
    });
  }

  // Create the units exactly once, when the order is first known as paid.
  let unitsCreated = 0;
  const hasUnits = order.items.some((i) => i.units.length > 0);
  if (o.state === 'PAID' && !hasUnits) {
    for (const item of order.items) {
      for (let n = 0; n < item.quantity; n++) {
        await tx.esimUnit.create({ data: { orderItemId: item.id, unitIndex: n, productCode: item.productCode } });
        unitsCreated++;
      }
    }
    await postPayout(tx, order.id, o.channel, order.itemsTotalSen, o.paidAt ?? now);
    await refreshOrderStatus(tx, order.id);
  }

  return {
    orderId: order.id,
    orderNo: order.orderNo,
    created,
    unitsCreated,
    needsCancellation: o.state === 'CANCELLED' && (hasUnits || unitsCreated > 0),
  };
}

/**
 * Revenue at payment time.
 *  - Website: the amount our payment gateway captured is final; the gateway fee is a separate posting.
 *  - Shopee / Lazada: the real figure (escrow amount / finance transactions) only exists later, so we post
 *    an ESTIMATE (paid × (1 − typical fee %)) that is replaced when the payout is synced.
 */
async function postPayout(tx: Tx, orderId: string, channel: Channel, paidSen: number, at: Date) {
  if (channel === 'WEBSITE') {
    await post(tx, { orderId, type: 'CHANNEL_PAYOUT', amountSen: paidSen, source: 'Website payment gateway: amount captured', externalRef: `WEB_PAYMENT:${orderId}`, occurredAt: at });
    const fee = Math.round((paidSen * config.website.paymentFeePct) / 100);
    if (fee > 0) {
      await post(tx, { orderId, type: 'PAYMENT_FEE', amountSen: -fee, source: `Website payment gateway fee (${config.website.paymentFeePct}%)`, externalRef: `WEB_FEE:${orderId}`, occurredAt: at });
    }
    return;
  }
  const pct = channel === 'SHOPEE' ? config.shopee.estimatedFeePct : config.lazada.estimatedFeePct;
  const est = Math.round((paidSen * (100 - pct)) / 100);
  await post(tx, {
    orderId,
    type: 'CHANNEL_PAYOUT',
    amountSen: est,
    source: `Estimate: buyer paid × (1 − ${pct}% typical ${channel} fees), until the real payout is synced`,
    externalRef: `PAYOUT_EST:${orderId}`,
    estimated: true,
    occurredAt: at,
  });
}
