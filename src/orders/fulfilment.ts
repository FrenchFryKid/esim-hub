/**
 * Buying and delivering eSIMs: one provider `order/create` per unit.
 *
 * Unit state machine (EsimUnit.status)
 *
 *   PENDING ──claim──▶ PURCHASING ──orderNo──▶ AWAITING_ISSUE ──webhook ok──▶ ISSUED ──send──▶ DELIVERED
 *      ▲                   │  │                       │
 *      │  timeout/5xx      │  │ rejected              │ webhook failed
 *      └── (same key) ─────┘  ▼                       ▼
 *      └──── retryable, new attempt/key ◀──────── FAILED (final, after max attempts or permanent error)
 *
 *   refund before purchase: PENDING/FAILED          ─▶ CANCELLED (nothing to claim back)
 *   refund after purchase:  PURCHASING … DELIVERED  ─▶ REVOKED   (never delivered/shown; provider claim)
 *
 * Duplicate safety, layer by layer
 *  1. A unit is bought only after it is claimed with a conditional update (PENDING -> PURCHASING),
 *     so two workers can never both send for the same unit.
 *  2. The idempotency key is committed to ProviderPurchase BEFORE the HTTP call and re-sent
 *     unchanged on any retry where the outcome is unknown (timeout, 5xx, crash). The provider
 *     returns the same order for the same key, so no second eSIM is bought.
 *  3. A new key (new attempt) is only created after the provider has definitively said no.
 *  4. Webhook handling is a conditional state transition on ProviderPurchase/EsimUnit: a repeated
 *     event finds the purchase already SUCCEEDED/FAILED and does nothing.
 *  5. Delivery claims ISSUED -> DELIVERED before sending, so the eSIM is sent at most once, and
 *     revoked units (REVOKED) are never picked up.
 */
import { randomUUID } from 'node:crypto';
import type { EsimStatus } from '@prisma/client';
import { config } from '../config';
import type { Tx } from '../db';
import type { Deps } from '../deps';
import { post } from '../finance/ledger';
import { ProviderError } from '../integrations/provider/client';
import { usdCentsToSen } from '../pricing/money';
import { getPricing } from '../pricing/service';
import { refreshOrderStatus } from './status';

/** Webhook failure codes worth another attempt (§7.2): no card available, provider error, balance. */
const RETRYABLE_ISSUE_CODES = new Set(['5044', '4000', '4010', '2000']);

const backoffMs = (n: number) => Math.min(30_000 * 2 ** Math.max(0, n - 1), 30 * 60_000);

// ─── Purchasing ─────────────────────────────────────────────────────────────

export async function processPendingUnits(deps: Deps, limit = 50) {
  await recoverStalePurchases(deps);
  const now = deps.now();
  const units = await deps.db.esimUnit.findMany({
    where: {
      status: 'PENDING',
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      orderItem: { order: { status: 'PROCESSING' } },
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
    select: { id: true },
  });
  const results = [];
  for (const u of units) results.push(await purchaseUnit(deps, u.id));
  return results;
}

/** A unit left in PURCHASING (process died mid-call) goes back to PENDING; its CREATED purchase keeps its key. */
export async function recoverStalePurchases(deps: Deps) {
  const cutoff = new Date(deps.now().getTime() - config.fulfilment.stalePurchasingMs);
  const r = await deps.db.esimUnit.updateMany({ where: { status: 'PURCHASING', claimedAt: { lt: cutoff } }, data: { status: 'PENDING' } });
  return r.count;
}

export type PurchaseOutcome = 'skipped' | 'accepted' | 'retry-same-key' | 'retry-new-attempt' | 'failed';

export async function purchaseUnit(deps: Deps, unitId: string): Promise<{ unitId: string; outcome: PurchaseOutcome; detail?: string }> {
  const { db, provider } = deps;

  // 1. Claim the unit and fix the idempotency key, in one committed transaction.
  const claim = await db.$transaction(async (tx) => {
    const claimed = await tx.esimUnit.updateMany({ where: { id: unitId, status: 'PENDING' }, data: { status: 'PURCHASING', claimedAt: deps.now() } });
    if (claimed.count === 0) return null;
    const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: unitId }, include: { orderItem: { include: { order: true } } } });
    // An unresolved attempt is re-sent with ITS key (we do not know whether the provider got it).
    let purchase = await tx.providerPurchase.findFirst({ where: { esimUnitId: unitId, status: 'CREATED' }, orderBy: { attemptNo: 'desc' } });
    if (!purchase) {
      const attemptNo = unit.attemptCount + 1;
      const { order, lineNo } = unit.orderItem;
      purchase = await tx.providerPurchase.create({
        data: {
          esimUnitId: unitId,
          attemptNo,
          idempotencyKey: randomUUID(),
          channelOrderNo: `${order.orderNo}-${lineNo}-${unit.unitIndex + 1}${attemptNo > 1 ? `-R${attemptNo}` : ''}`,
        },
      });
      await tx.esimUnit.update({ where: { id: unitId }, data: { attemptCount: attemptNo } });
    }
    purchase = await tx.providerPurchase.update({ where: { id: purchase.id }, data: { requestCount: { increment: 1 } } });
    return { unit, purchase };
  });
  if (!claim) return { unitId, outcome: 'skipped' };
  const { unit, purchase } = claim;

  // 2. Call the provider OUTSIDE any DB transaction.
  try {
    const res = await provider.createOrder({
      productCode: unit.productCode,
      channelOrderNo: purchase.channelOrderNo,
      idempotencyKey: purchase.idempotencyKey,
      // No `email`: we deliver ourselves, so a refunded eSIM is never emailed by the provider.
    });
    await db.$transaction(async (tx) => {
      await tx.providerPurchase.updateMany({ where: { id: purchase.id, status: 'CREATED' }, data: { status: 'ACCEPTED', providerOrderNo: res.orderNo } });
      // Only if nothing else moved the unit meanwhile (the webhook can beat this response; a refund can revoke it).
      await tx.esimUnit.updateMany({ where: { id: unitId, status: 'PURCHASING' }, data: { status: 'AWAITING_ISSUE', providerOrderNo: res.orderNo } });
    });
    return { unitId, outcome: 'accepted', detail: res.orderNo };
  } catch (e) {
    const err = e instanceof ProviderError ? e : new ProviderError(String((e as Error)?.message ?? e), 'RETRY_SAME_KEY', 'UNKNOWN');
    return db.$transaction(async (tx) => {
      if (err.kind === 'RETRY_SAME_KEY') {
        if (err.subCode === '5000') {
          // "Order with this idempotency key still processing": it exists, wait for the webhook.
          await tx.esimUnit.updateMany({ where: { id: unitId, status: 'PURCHASING' }, data: { status: 'AWAITING_ISSUE' } });
          return { unitId, outcome: 'accepted' as const, detail: 'still processing' };
        }
        await tx.esimUnit.updateMany({
          where: { id: unitId, status: 'PURCHASING' },
          data: { status: 'PENDING', nextAttemptAt: new Date(deps.now().getTime() + backoffMs(purchase.requestCount)), failureReason: err.message },
        });
        return { unitId, outcome: 'retry-same-key' as const, detail: err.message };
      }
      // REJECTED: the provider did not create anything for this key.
      await tx.providerPurchase.update({ where: { id: purchase.id }, data: { status: 'FAILED', errorCode: err.subCode ?? err.code, errorMessage: err.message, resolvedAt: deps.now() } });
      const outcome = await failOrRetryUnit(tx, deps, unitId, err.retryable, err.message);
      return { unitId, outcome, detail: err.message };
    });
  }
}

async function failOrRetryUnit(tx: Tx, deps: Deps, unitId: string, retryable: boolean, reason: string): Promise<PurchaseOutcome> {
  const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: unitId }, include: { orderItem: true } });
  const live: EsimStatus[] = ['PENDING', 'PURCHASING', 'AWAITING_ISSUE'];
  if (!live.includes(unit.status)) {
    // Refunded while in flight and nothing was bought after all.
    if (unit.status === 'REVOKED' && !unit.iccid) await markNothingBought(tx, deps, unitId);
    await refreshOrderStatus(tx, unit.orderItem.orderId);
    return 'failed';
  }
  const again = retryable && unit.attemptCount < config.fulfilment.maxAttempts;
  await tx.esimUnit.update({
    where: { id: unitId },
    data: again
      ? { status: 'PENDING', nextAttemptAt: new Date(deps.now().getTime() + backoffMs(unit.attemptCount + 1)), failureReason: reason }
      : { status: 'FAILED', failureReason: reason, nextAttemptAt: null },
  });
  await refreshOrderStatus(tx, unit.orderItem.orderId);
  return again ? 'retry-new-attempt' : 'failed';
}

/** A revoked unit turned out never to have been bought: nothing to claim from the provider. */
async function markNothingBought(tx: Tx, deps: Deps, unitId: string) {
  await tx.esimUnit.update({ where: { id: unitId }, data: { status: 'CANCELLED' } });
  await tx.refundLine.updateMany({
    where: { esimUnitId: unitId, activeUnitId: { not: null }, providerCreditUsdCents: null },
    data: { providerCreditUsdCents: 0, providerCreditRecordedAt: deps.now(), providerCreditRecordedBy: 'system', providerCreditNote: 'nothing was bought from the provider' },
  });
}

// ─── Provider eventType = 1 ─────────────────────────────────────────────────

export interface OrderCreatedEvent {
  code: string;
  msg?: string;
  data: {
    eventType: 1;
    idempotencyKey?: string;
    orderInfo?: { orderNo?: string; channelOrderNo?: string; iccid?: string; qrCode?: string; latestActivationTime?: string };
  };
}

export async function onOrderCreated(deps: Deps, ev: OrderCreatedEvent): Promise<string> {
  const info = ev.data.orderInfo ?? {};
  return deps.db.$transaction(async (tx) => {
    const purchase =
      (ev.data.idempotencyKey && (await tx.providerPurchase.findUnique({ where: { idempotencyKey: ev.data.idempotencyKey } }))) ||
      (info.channelOrderNo && (await tx.providerPurchase.findUnique({ where: { channelOrderNo: info.channelOrderNo } }))) ||
      null;
    // Unknown purchase: still acknowledged (§7.1), recorded in InboundEvent for investigation.
    if (!purchase) return 'ignored: unknown purchase';

    const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: purchase.esimUnitId }, include: { orderItem: true } });
    const orderId = unit.orderItem.orderId;

    if (ev.code !== '0000') {
      if (purchase.status === 'SUCCEEDED' || purchase.status === 'FAILED') return `duplicate: purchase already ${purchase.status}`;
      await tx.providerPurchase.update({ where: { id: purchase.id }, data: { status: 'FAILED', errorCode: ev.code, errorMessage: ev.msg ?? null, resolvedAt: deps.now(), providerOrderNo: info.orderNo || purchase.providerOrderNo } });
      const outcome = await failOrRetryUnit(tx, deps, unit.id, RETRYABLE_ISSUE_CODES.has(ev.code), `issue failed: ${ev.code} ${ev.msg ?? ''}`.trim());
      return `issue failed (${ev.code}) -> ${outcome}`;
    }

    if (purchase.status === 'SUCCEEDED') return 'duplicate: already issued';
    if (!info.iccid || !info.qrCode) throw new Error('success event without iccid/qrCode');

    await tx.providerPurchase.update({ where: { id: purchase.id }, data: { status: 'SUCCEEDED', providerOrderNo: info.orderNo || purchase.providerOrderNo, resolvedAt: deps.now() } });

    // Cost snapshot: the product's netPrice now, at the current FX rate.
    const product = await tx.providerProduct.findUniqueOrThrow({ where: { productCode: unit.productCode } });
    const { usdToMyr } = await getPricing(tx);
    const esim = {
      iccid: info.iccid,
      qrCode: info.qrCode,
      providerOrderNo: info.orderNo || purchase.providerOrderNo,
      latestActivationTime: info.latestActivationTime ? new Date(info.latestActivationTime) : null,
      costUsdCents: product.netPriceUsdCents,
      usdToMyr,
      issuedAt: deps.now(),
    };
    await post(tx, {
      orderId,
      type: 'ESIM_COST',
      amountSen: -usdCentsToSen(product.netPriceUsdCents, usdToMyr),
      originalCurrency: 'USD',
      originalMinor: -product.netPriceUsdCents,
      fxRate: usdToMyr,
      source: `Provider netPrice of ${unit.productCode} (order ${esim.providerOrderNo})`,
      externalRef: `ESIM_COST:${purchase.id}`,
      occurredAt: deps.now(),
    });

    let result: string;
    if (unit.status === 'REVOKED' || unit.status === 'CANCELLED') {
      // Refunded while being bought: keep the eSIM on record (needed for the provider claim), never deliver it.
      await tx.esimUnit.update({ where: { id: unit.id }, data: { ...esim, status: 'REVOKED', revokedAt: unit.revokedAt ?? deps.now() } });
      // If we had assumed "nothing bought", the provider credit has to be claimed after all.
      await tx.refundLine.updateMany({
        where: { esimUnitId: unit.id, activeUnitId: { not: null }, providerCreditRecordedBy: 'system' },
        data: { providerCreditUsdCents: null, providerCreditRecordedAt: null, providerCreditRecordedBy: null, providerCreditNote: null },
      });
      result = 'issued for a refunded unit: stored, not delivered';
    } else if (unit.iccid) {
      // A second eSIM for a unit that already has one. Should be impossible (new keys only after a definitive failure)
      // but money was spent: keep the evidence for a provider claim.
      result = `ANOMALY: unit ${unit.id} already has ${unit.iccid}; extra eSIM ${info.iccid} needs a provider refund`;
    } else {
      await tx.esimUnit.update({ where: { id: unit.id }, data: { ...esim, status: 'ISSUED', failureReason: null } });
      result = 'issued';
    }
    await refreshOrderStatus(tx, orderId);
    return result;
  });
}

// ─── Provider eventType = 4 / 5 ─────────────────────────────────────────────

export async function onProfileStatus(deps: Deps, rows: { iccid: string; state: string }[]): Promise<string> {
  let n = 0;
  for (const r of rows) n += (await deps.db.esimUnit.updateMany({ where: { iccid: r.iccid }, data: { profileState: r.state } })).count;
  return `profile state updated on ${n} unit(s)`;
}

export async function onOrderStatus(deps: Deps, rows: { orderNo: string; iccid?: string; orderStatus: string; statusChangeTime?: string }[]): Promise<string> {
  let n = 0;
  for (const r of rows) {
    const unit = await deps.db.esimUnit.findFirst({ where: { OR: [{ providerOrderNo: r.orderNo }, ...(r.iccid ? [{ iccid: r.iccid }] : [])] } });
    if (!unit) continue;
    const activated = ['ACTIVATED', 'INUSE', 'USED'].includes(r.orderStatus);
    await deps.db.esimUnit.update({
      where: { id: unit.id },
      data: {
        providerOrderStatus: r.orderStatus,
        ...(activated && !unit.activatedAt ? { activatedAt: r.statusChangeTime ? new Date(r.statusChangeTime) : deps.now() } : {}),
      },
    });
    n++;
  }
  return `order status updated on ${n} unit(s)`;
}

// ─── Delivery ───────────────────────────────────────────────────────────────

export async function deliverIssuedUnits(deps: Deps, limit = 100) {
  const { db } = deps;
  const units = await db.esimUnit.findMany({ where: { status: 'ISSUED' }, include: { orderItem: { include: { order: true } } }, take: limit });
  const byOrder = new Map<string, typeof units>();
  for (const u of units) {
    const k = u.orderItem.orderId;
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k)!.push(u);
  }
  let delivered = 0;
  for (const [orderId, list] of byOrder) {
    const at = deps.now();
    // Claim first: only units still ISSUED (not revoked meanwhile) are sent, and only once.
    const claimed: typeof list = [];
    for (const u of list) {
      const r = await db.esimUnit.updateMany({ where: { id: u.id, status: 'ISSUED' }, data: { status: 'DELIVERED', deliveredAt: at } });
      if (r.count) claimed.push(u);
    }
    if (!claimed.length) continue;
    const order = claimed[0].orderItem.order;
    try {
      await deps.delivery.deliver({
        channel: order.channel,
        orderNo: order.orderNo,
        externalOrderId: order.externalOrderId,
        buyerEmail: order.buyerEmail,
        esims: claimed.map((u) => ({ unitId: u.id, iccid: u.iccid!, qrCode: u.qrCode!, productCode: u.productCode })),
      });
      delivered += claimed.length;
    } catch {
      // Not sent: put them back so the next run retries.
      await db.esimUnit.updateMany({ where: { id: { in: claimed.map((u) => u.id) }, status: 'DELIVERED', deliveredAt: at }, data: { status: 'ISSUED', deliveredAt: null } });
    }
    await refreshOrderStatus(db, orderId);
  }
  return delivered;
}

// ─── Buyer view ─────────────────────────────────────────────────────────────

const SHOWABLE: EsimStatus[] = ['ISSUED', 'DELIVERED'];

/** What the buyer may see. QR codes of refunded (REVOKED/CANCELLED) eSIMs are never returned. */
export async function orderView(deps: Pick<Deps, 'db'>, orderId: string) {
  const order = await deps.db.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { orderBy: { lineNo: 'asc' }, include: { variation: { include: { listing: true } }, units: { orderBy: { unitIndex: 'asc' } } } } },
  });
  return {
    orderNo: order.orderNo,
    channel: order.channel,
    status: order.status,
    items: order.items.map((i) => ({
      lineNo: i.lineNo,
      productCode: i.productCode,
      title: i.variation ? `${i.variation.listing.title} — ${i.variation.tier1Label}, ${i.variation.tier2Label}` : i.productCode,
      quantity: i.quantity,
      unitPrice: (i.unitPriceSen / 100).toFixed(2),
      esims: i.units.map((u) => ({
        unitId: u.id,
        status: u.status,
        ...(SHOWABLE.includes(u.status) ? { iccid: u.iccid, qrCode: u.qrCode, latestActivationTime: u.latestActivationTime } : {}),
      })),
    })),
  };
}
