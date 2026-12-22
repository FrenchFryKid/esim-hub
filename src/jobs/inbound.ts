/**
 * Inbound event log (webhooks / pushes). Every event is stored before it is processed.
 * An exact redelivery of an event that was already processed is acknowledged straight away.
 * Business handlers are idempotent on their own as well; this is the audit trail and a fast path.
 */
import { createHash } from 'node:crypto';
import type { EventSource } from '@prisma/client';
import type { Db } from '../db';
import { isUniqueViolation } from '../db';

export function dedupeKeyOf(source: EventSource, content: string): string {
  return createHash('sha256').update(`${source}\n${content}`).digest('hex');
}

export async function recordInbound(db: Db, e: { source: EventSource; eventType: string; dedupeKey: string; payload: string; signatureValid: boolean }) {
  const existing = await db.inboundEvent.findUnique({ where: { dedupeKey: e.dedupeKey } });
  if (existing) {
    const updated = await db.inboundEvent.update({ where: { id: existing.id }, data: { receivedCount: { increment: 1 } } });
    return { event: updated, alreadyProcessed: existing.processedAt !== null };
  }
  try {
    return { event: await db.inboundEvent.create({ data: e }), alreadyProcessed: false };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const again = await db.inboundEvent.findUniqueOrThrow({ where: { dedupeKey: e.dedupeKey } });
    return { event: again, alreadyProcessed: again.processedAt !== null };
  }
}

export async function markProcessed(db: Db, id: string, outcome: string) {
  await db.inboundEvent.update({ where: { id }, data: { processedAt: new Date(), outcome: outcome.slice(0, 2000) } });
}

export async function markFailed(db: Db, id: string, outcome: string) {
  await db.inboundEvent.update({ where: { id }, data: { outcome: `ERROR: ${outcome}`.slice(0, 2000) } });
}
