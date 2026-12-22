/**
 * Refunds, for every channel.
 *
 * A refund covers specific eSIMs (RefundLine per EsimUnit), so the three required cases are the
 * same mechanism with different inputs:
 *   1. before activation   -> line state NOT_PURCHASED / NOT_ISSUED / NOT_ACTIVATED, full amount
 *   2. after a few days    -> state IN_USE, buyer amount pro-rata (website) or what the platform
 *                             refunded (marketplaces); provider credit keyed in later, often partial
 *   3. partial             -> 1 line for an order with 3 units; the other 2 are untouched
 *
 * Two amounts per line, never mixed:
 *   buyerRefundSen           what the buyer got back (MYR)
 *   providerCreditUsdCents   what the provider credited us (USD), recorded by an admin after the
 *                            manual claim (the provider has no refund API). null = not recorded yet.
 *
 * Approving a refund revokes the eSIM: it is never delivered (delivery only picks ISSUED units)
 * and never shown again (orderView hides REVOKED/CANCELLED QR codes).
 */
import type { Channel, EsimStatus, EsimUnit } from '@prisma/client';
import type { Tx } from '../db';
import type { Deps } from '../deps';
import { post } from '../finance/ledger';
import { usdCentsToSen } from '../pricing/money';
import { refreshOrderStatus } from '../orders/status';

export type Decision = 'APPROVE' | 'REQUEST' | 'AUTO' | 'REJECT';

export interface RefundRequest {
  orderId: string;
  source: Channel;
  /** Shopee return_sn, Lazada reverse_order_id, or the website's refund request id. Idempotency key. */
  externalRefundId: string;
  reason?: string | null;
  requestedAt?: Date;
  /** Which eSIMs. Website: explicit unit ids. Marketplaces: quantity per order item. Neither: all units. */
  unitIds?: string[];
  quantities?: { orderItemId: string; quantity: number }[];
  /** Total paid back to the buyer. Marketplaces: the platform's refund amount. Website: optional, policy default. */
  buyerRefundSen?: number;
  /**
   * APPROVE: already decided (a marketplace has refunded the buyer, or an order was cancelled).
   * REQUEST: needs an admin decision. REJECT: refused. AUTO: approve if no eSIM has been activated
   * yet (case 1 is safe to automate), otherwise leave for an admin.
   */
  decision: Decision;
}

export class RefundError extends Error {}

type UnitState = 'NOT_PURCHASED' | 'NOT_ISSUED' | 'NOT_ACTIVATED' | 'IN_USE' | 'USED_UP' | 'EXPIRED';

export function unitState(u: Pick<EsimUnit, 'status' | 'providerOrderStatus' | 'activatedAt'>): UnitState {
  if (u.status === 'PENDING' || u.status === 'FAILED' || u.status === 'CANCELLED') return 'NOT_PURCHASED';
  if (u.status === 'PURCHASING' || u.status === 'AWAITING_ISSUE') return 'NOT_ISSUED';
  switch (u.providerOrderStatus) {
    case 'USED':
      return 'USED_UP';
    case 'EXPIRED':
    case 'TERMINATION':
      return 'EXPIRED';
    case 'ACTIVATED':
    case 'INUSE':
      return 'IN_USE';
    default:
      return u.activatedAt ? 'IN_USE' : 'NOT_ACTIVATED';
  }
}

const BEFORE_ACTIVATION: UnitState[] = ['NOT_PURCHASED', 'NOT_ISSUED', 'NOT_ACTIVATED'];

/** Lower = refund this unit first when the channel only says "quantity N" (refund what costs us least). */
const PICK_ORDER: Record<UnitState, number> = { NOT_PURCHASED: 0, NOT_ISSUED: 1, NOT_ACTIVATED: 2, IN_USE: 3, USED_UP: 4, EXPIRED: 5 };

/**
 * Default buyer refund on the website (an admin can change it before approving):
 * full price before activation, unused days pro-rata once in use, nothing once used up/expired.
 */
export function suggestedBuyerRefundSen(unitPriceSen: number, state: UnitState, usageDays: number, daysUsed: number): number {
  if (BEFORE_ACTIVATION.includes(state)) return unitPriceSen;
  if (state === 'IN_USE') return Math.floor((unitPriceSen * Math.max(0, usageDays - daysUsed)) / usageDays);
  return 0;
}

/** Splits a total over lines in proportion to their weights; remainders go to the largest fractions. */
export function allocate(totalSen: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const raw = weights.map((w) => (totalSen * w) / sum);
  const out = raw.map(Math.floor);
  let rest = totalSen - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; rest > 0; k++, rest--) out[order[k % order.length][1]]++;
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────

export async function createRefund(deps: Pick<Deps, 'db' | 'now'>, req: RefundRequest) {
  return deps.db.$transaction(async (tx) => {
    const existing = await tx.refund.findUnique({ where: { orderId_externalRefundId: { orderId: req.orderId, externalRefundId: req.externalRefundId } }, include: { lines: true } });
    if (existing) {
      // Same request again (retry, re-push, poll): only a status move is applied.
      if (existing.status === 'REQUESTED') {
        if (req.decision === 'APPROVE') await approveTx(tx, deps.now(), existing.id, undefined, req.buyerRefundSen);
        if (req.decision === 'REJECT') await rejectTx(tx, deps.now(), existing.id);
      }
      return tx.refund.findUniqueOrThrow({ where: { id: existing.id }, include: { lines: true } });
    }

    const order = await tx.order.findUniqueOrThrow({
      where: { id: req.orderId },
      include: { items: { include: { units: { include: { refundLines: { where: { activeUnitId: { not: null } } } } } } } },
    });
    const now = deps.now();
    const products = new Map(
      (await tx.providerProduct.findMany({ where: { productCode: { in: order.items.map((i) => i.productCode) } } })).map((p) => [p.productCode, p]),
    );
    const candidates = order.items.flatMap((item) =>
      item.units.filter((u) => u.refundLines.length === 0).map((u) => {
        const state = unitState(u);
        const daysUsed = u.activatedAt ? Math.max(1, Math.ceil((now.getTime() - u.activatedAt.getTime()) / 86400_000)) : 0;
        return { unit: u, item, state, daysUsed };
      }),
    );

    // Which units?
    let chosen: typeof candidates;
    if (req.unitIds?.length) {
      chosen = req.unitIds.map((id) => {
        const c = candidates.find((x) => x.unit.id === id);
        if (!c) throw new RefundError(`eSIM ${id} is not part of this order or is already refunded`);
        return c;
      });
    } else if (req.quantities?.length) {
      chosen = req.quantities.flatMap(({ orderItemId, quantity }) => {
        const pool = candidates
          .filter((c) => c.item.id === orderItemId)
          .sort((a, b) => PICK_ORDER[a.state] - PICK_ORDER[b.state] || b.unit.unitIndex - a.unit.unitIndex);
        if (pool.length < quantity) throw new RefundError(`only ${pool.length} refundable eSIM(s) left on line ${orderItemId}, ${quantity} requested`);
        return pool.slice(0, quantity);
      });
    } else {
      chosen = candidates;
    }
    if (chosen.length === 0) throw new RefundError('nothing left to refund on this order');

    // Buyer amounts
    const suggested = chosen.map((c) => suggestedBuyerRefundSen(c.item.unitPriceSen, c.state, products.get(c.item.productCode)?.usageDays ?? 1, c.daysUsed));
    const amounts = req.buyerRefundSen !== undefined ? allocate(req.buyerRefundSen, chosen.map((c) => c.item.unitPriceSen)) : suggested;
    const alreadyRefunded = (await tx.refund.aggregate({ where: { orderId: order.id, status: { in: ['APPROVED', 'COMPLETED'] } }, _sum: { buyerRefundSen: true } }))._sum.buyerRefundSen ?? 0;
    const total = amounts.reduce((a, b) => a + b, 0);
    if (total < 0 || alreadyRefunded + total > order.itemsTotalSen) throw new RefundError(`refund ${total} sen exceeds what is left of the order (${order.itemsTotalSen - alreadyRefunded} sen)`);

    const refund = await tx.refund.create({
      data: {
        orderId: order.id,
        source: req.source,
        externalRefundId: req.externalRefundId,
        reason: req.reason ?? null,
        buyerRefundSen: total,
        requestedAt: req.requestedAt ?? now,
        lines: {
          create: chosen.map((c, i) => ({
            esimUnitId: c.unit.id,
            activeUnitId: c.unit.id, // UNIQUE: an eSIM cannot be in two live refunds
            buyerRefundSen: amounts[i],
            unitStateAtRefund: c.state,
            daysUsedAtRefund: c.daysUsed || null,
          })),
        },
      },
    });

    const decision = req.decision === 'AUTO' ? (chosen.every((c) => BEFORE_ACTIVATION.includes(c.state)) ? 'APPROVE' : 'REQUEST') : req.decision;
    if (decision === 'APPROVE') await approveTx(tx, now, refund.id);
    if (decision === 'REJECT') await rejectTx(tx, now, refund.id);
    return tx.refund.findUniqueOrThrow({ where: { id: refund.id }, include: { lines: true } });
  });
}

/** Admin approves a REQUESTED refund, optionally changing the buyer amount of some lines. */
export async function approveRefund(deps: Pick<Deps, 'db' | 'now'>, refundId: string, lineAmounts?: Record<string, number>) {
  return deps.db.$transaction(async (tx) => {
    await approveTx(tx, deps.now(), refundId, lineAmounts);
    return tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { lines: true } });
  });
}

export async function rejectRefund(deps: Pick<Deps, 'db' | 'now'>, refundId: string) {
  return deps.db.$transaction(async (tx) => {
    await rejectTx(tx, deps.now(), refundId);
    return tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { lines: true } });
  });
}

async function approveTx(tx: Tx, now: Date, refundId: string, lineAmounts?: Record<string, number>, newTotalSen?: number) {
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { order: true, lines: { include: { unit: { include: { orderItem: true } } } } } });
  if (refund.status === 'APPROVED' || refund.status === 'COMPLETED') return; // idempotent
  if (refund.status !== 'REQUESTED') throw new RefundError(`refund is ${refund.status}`);

  // Final buyer amounts: admin overrides per line, or a new total from the marketplace.
  let amounts = refund.lines.map((l) => l.buyerRefundSen);
  if (newTotalSen !== undefined) amounts = allocate(newTotalSen, refund.lines.map((l) => l.unit.orderItem.unitPriceSen));
  if (lineAmounts) {
    amounts = refund.lines.map((l, i) => {
      const v = lineAmounts[l.id];
      if (v === undefined) return amounts[i];
      if (!Number.isInteger(v) || v < 0 || v > l.unit.orderItem.unitPriceSen) throw new RefundError(`line ${l.id}: amount must be between 0 and the unit price`);
      return v;
    });
  }
  const total = amounts.reduce((a, b) => a + b, 0);
  const alreadyRefunded = (await tx.refund.aggregate({ where: { orderId: refund.orderId, status: { in: ['APPROVED', 'COMPLETED'] } }, _sum: { buyerRefundSen: true } }))._sum.buyerRefundSen ?? 0;
  if (alreadyRefunded + total > refund.order.itemsTotalSen) throw new RefundError('refund exceeds what is left of the order');

  for (const [i, line] of refund.lines.entries()) {
    await tx.refundLine.update({ where: { id: line.id }, data: { buyerRefundSen: amounts[i] } });
    await revokeUnit(tx, now, line.unit.id, line.id);
  }
  await tx.refund.update({ where: { id: refundId }, data: { status: 'APPROVED', buyerRefundSen: total, decidedAt: now } });

  // Ledger. Website: we pay the buyer back ourselves -> final posting. Marketplaces: the platform pays
  // the buyer and nets it out of our payout, so this is a placeholder that the payout sync replaces.
  const marketplace = refund.order.channel !== 'WEBSITE';
  if (total > 0) {
    await post(tx, {
      orderId: refund.orderId,
      type: 'BUYER_REFUND',
      amountSen: -total,
      source: marketplace
        ? `Estimate: ${refund.order.channel} refund ${refund.externalRefundId}; replaced by the channel payout figure`
        : `Website refund ${refund.externalRefundId} paid back through the payment gateway`,
      externalRef: `BUYER_REFUND:${refund.id}`,
      estimated: marketplace,
      occurredAt: now,
    });
  }
  await completeIfSettled(tx, now, refundId);
  await refreshOrderStatus(tx, refund.orderId);
}

async function rejectTx(tx: Tx, now: Date, refundId: string) {
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
  if (refund.status === 'REJECTED') return;
  if (refund.status !== 'REQUESTED') throw new RefundError(`refund is ${refund.status}, cannot reject`);
  await tx.refundLine.updateMany({ where: { refundId }, data: { activeUnitId: null } }); // eSIMs may be refunded later
  await tx.refund.update({ where: { id: refundId }, data: { status: 'REJECTED', decidedAt: now } });
}

const NOT_BOUGHT: EsimStatus[] = ['PENDING', 'FAILED'];
const BOUGHT_OR_BUYING: EsimStatus[] = ['PURCHASING', 'AWAITING_ISSUE', 'ISSUED', 'DELIVERED'];

async function revokeUnit(tx: Tx, now: Date, unitId: string, lineId: string) {
  const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: unitId } });
  if (NOT_BOUGHT.includes(unit.status)) {
    // Nothing was (or will be) bought: stop the purchase; nothing to claim from the provider.
    await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'CANCELLED', revokedAt: now, nextAttemptAt: null } });
    await tx.refundLine.update({
      where: { id: lineId },
      data: { providerCreditUsdCents: 0, providerCreditRecordedAt: now, providerCreditRecordedBy: 'system', providerCreditNote: 'nothing was bought from the provider' },
    });
  } else if (BOUGHT_OR_BUYING.includes(unit.status)) {
    // Bought (or being bought): never deliver/show it; an admin claims the cost back from the provider.
    await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'REVOKED', revokedAt: now } });
  }
}

async function completeIfSettled(tx: Tx, now: Date, refundId: string) {
  const r = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { lines: true } });
  if (r.status === 'APPROVED' && r.lines.every((l) => l.providerCreditUsdCents !== null)) {
    await tx.refund.update({ where: { id: refundId }, data: { status: 'COMPLETED', completedAt: now } });
  }
}

/**
 * Admin keys in what the provider credited back for one refunded eSIM (0 allowed). Can be
 * corrected later: the ledger posting is replaced, not duplicated.
 * Converted to MYR at the FX rate of the eSIM's own cost posting, so a full credit cancels the
 * cost exactly and FX movement between purchase and refund does not appear as profit or loss.
 */
export async function recordProviderCredit(deps: Pick<Deps, 'db' | 'now'>, refundLineId: string, creditUsdCents: number, by: string, note?: string) {
  if (!Number.isInteger(creditUsdCents) || creditUsdCents < 0) throw new RefundError('credit must be 0 or more');
  return deps.db.$transaction(async (tx) => {
    const line = await tx.refundLine.findUniqueOrThrow({ where: { id: refundLineId }, include: { refund: true, unit: true } });
    if (line.refund.status !== 'APPROVED' && line.refund.status !== 'COMPLETED') throw new RefundError(`refund is ${line.refund.status}`);
    const cost = line.unit.costUsdCents ?? 0;
    if (creditUsdCents > cost) throw new RefundError(`credit ${creditUsdCents} > what the eSIM cost (${cost} US cents)`);
    const now = deps.now();
    await tx.refundLine.update({
      where: { id: refundLineId },
      data: { providerCreditUsdCents: creditUsdCents, providerCreditRecordedAt: now, providerCreditRecordedBy: by, providerCreditNote: note ?? null },
    });
    const fx = line.unit.usdToMyr ?? '0';
    await post(
      tx,
      {
        orderId: line.refund.orderId,
        type: 'PROVIDER_CREDIT',
        amountSen: usdCentsToSen(creditUsdCents, fx),
        originalCurrency: 'USD',
        originalMinor: creditUsdCents,
        fxRate: fx,
        source: `Provider credit for ${line.unit.iccid ?? line.unit.id}, keyed in by ${by}${note ? ` (${note})` : ''}`,
        externalRef: `PROVIDER_CREDIT:${refundLineId}`,
        occurredAt: now,
      },
      true,
    );
    await completeIfSettled(tx, now, line.refundId);
    return tx.refundLine.findUniqueOrThrow({ where: { id: refundLineId } });
  });
}
