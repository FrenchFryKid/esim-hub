/**
 * Transactional outbox. A job is written in the same transaction as the change that needs it
 * (e.g. a price edit), so the change and "remember to push it" commit or roll back together.
 *
 * Jobs are coalesced by dedupeKey: re-enqueueing a key that is pending, done or failed resets it
 * to PENDING with the latest payload. A handler must therefore read the CURRENT state from the DB
 * (e.g. the current price) rather than trust the payload. That makes "edit price 10 times" = one
 * push of the latest price, and makes running a job twice harmless.
 */
import type { OutboxJob } from '@prisma/client';
import type { Db } from '../db';
import type { Deps } from '../deps';

export type JobType = 'PUSH_PRICE' | 'SYNC_PAYOUT' | 'PUBLISH_LISTING';

export async function enqueue(db: Db, type: JobType, dedupeKey: string, payload: object, runAfter: Date): Promise<void> {
  const key = `${type}:${dedupeKey}`;
  await db.outboxJob.upsert({
    where: { dedupeKey: key },
    create: { type, dedupeKey: key, payload: JSON.stringify(payload), runAfter },
    update: { payload: JSON.stringify(payload), status: 'PENDING', attempts: 0, runAfter, lastError: null },
  });
}

export type JobHandler = (deps: Deps, payload: any) => Promise<void>;

const MAX_ATTEMPTS = 8;

export async function runOutbox(deps: Deps, handlers: Partial<Record<JobType, JobHandler>>, limit = 50): Promise<{ done: number; failed: number }> {
  const { db } = deps;
  const now = deps.now();
  const jobs = await db.outboxJob.findMany({
    where: { status: 'PENDING', runAfter: { lte: now } },
    orderBy: { runAfter: 'asc' },
    take: limit,
  });
  let done = 0;
  let failed = 0;
  for (const job of jobs) {
    // Claim: only one worker can move PENDING -> RUNNING.
    const claimed = await db.outboxJob.updateMany({ where: { id: job.id, status: 'PENDING', updatedAt: job.updatedAt }, data: { status: 'RUNNING' } });
    if (claimed.count === 0) continue;
    const running = (await db.outboxJob.findUnique({ where: { id: job.id } })) as OutboxJob;
    const handler = handlers[job.type as JobType];
    try {
      if (!handler) throw new Error(`no handler for job type ${job.type}`);
      await handler(deps, JSON.parse(job.payload));
      // If the job was re-enqueued while running, updatedAt moved on and it stays PENDING to run again.
      await db.outboxJob.updateMany({ where: { id: job.id, status: 'RUNNING', updatedAt: running.updatedAt }, data: { status: 'DONE' } });
      done++;
    } catch (e) {
      const attempts = job.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
      await db.outboxJob.updateMany({
        where: { id: job.id, status: 'RUNNING', updatedAt: running.updatedAt },
        data: {
          status: giveUp ? 'FAILED' : 'PENDING',
          attempts,
          lastError: (e as Error).message.slice(0, 1000),
          runAfter: new Date(now.getTime() + Math.min(2 ** attempts, 60) * 60_000),
        },
      });
      failed++;
    }
  }
  return { done, failed };
}
