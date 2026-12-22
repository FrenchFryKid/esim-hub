/**
 * Background work, run every few seconds by src/server.ts (or on demand: POST /api/admin/jobs/run).
 * Each step only touches rows it has claimed with a conditional update, so several worker
 * processes can run side by side.
 */
import type { Deps } from '../deps';
import { syncPayout } from '../finance/payout';
import { publishListing } from '../listings/persist';
import { deliverIssuedUnits, processPendingUnits } from '../orders/fulfilment';
import { pushListingPrices } from '../pricing/service';
import { runOutbox } from './outbox';

export async function runWorkerOnce(deps: Deps) {
  const purchases = await processPendingUnits(deps);
  const delivered = await deliverIssuedUnits(deps);
  const jobs = await runOutbox(deps, {
    PUSH_PRICE: pushListingPrices,
    SYNC_PAYOUT: (d, p) => syncPayout(d, p).then(() => undefined),
    PUBLISH_LISTING: (d, p) => publishListing(d, p.listingId),
  });
  return { purchases: purchases.length, delivered, jobs };
}

// One background worker per process; the demo pauses it so the two do not race for the same units.
let paused = 0;
let running = false;

/** Runs fn while the background worker is idle and held back. */
export async function whileWorkerPaused<T>(fn: () => Promise<T>): Promise<T> {
  paused++;
  try {
    while (running) await new Promise((r) => setTimeout(r, 20));
    return await fn();
  } finally {
    paused--;
  }
}

export function startWorker(deps: Deps, everyMs = 3000) {
  const timer = setInterval(async () => {
    if (running || paused) return;
    running = true;
    try {
      await runWorkerOnce(deps);
    } catch (e) {
      console.error('[worker]', e);
    } finally {
      running = false;
    }
  }, everyMs);
  return () => clearInterval(timer);
}
