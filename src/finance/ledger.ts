/**
 * Order ledger: signed MYR postings, one per source document. Profit = SUM(amountSen).
 * Posting is idempotent on externalRef (UNIQUE): posting the same document twice is a no-op,
 * or an update when `replace` is set (e.g. an admin corrects a provider credit).
 */
import type { LedgerType } from '@prisma/client';
import type { Db } from '../db';

export interface Posting {
  orderId: string;
  type: LedgerType;
  amountSen: number;
  originalCurrency?: 'MYR' | 'USD';
  originalMinor?: number;
  fxRate?: string | null;
  source: string;
  externalRef: string;
  estimated?: boolean;
  occurredAt: Date;
}

export async function post(db: Db, p: Posting, replace = false): Promise<void> {
  const data = {
    orderId: p.orderId,
    type: p.type,
    amountSen: p.amountSen,
    originalCurrency: p.originalCurrency ?? 'MYR',
    originalMinor: p.originalMinor ?? p.amountSen,
    fxRate: p.fxRate ?? null,
    source: p.source,
    estimated: p.estimated ?? false,
    occurredAt: p.occurredAt,
  };
  await db.ledgerEntry.upsert({
    where: { externalRef: p.externalRef },
    create: { externalRef: p.externalRef, ...data },
    update: replace ? data : {},
  });
}

/** Removes placeholder postings once the channel's real figure is known. */
export async function dropEstimates(db: Db, orderId: string, types: LedgerType[]): Promise<number> {
  const r = await db.ledgerEntry.deleteMany({ where: { orderId, estimated: true, type: { in: types } } });
  return r.count;
}
