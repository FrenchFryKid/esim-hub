/**
 * Provider webhook endpoint logic (§7). Must answer within 10 s with exactly
 * {"code":"0000","msg":"success"}, also for orders we cannot find. Anything else = retry.
 *  - bad signature        -> 401, not processed (a forged event must not issue or fail an eSIM)
 *  - processing exception -> 500, so the provider retries (handlers are idempotent)
 */
import { config } from '../../config';
import type { Deps } from '../../deps';
import { dedupeKeyOf, markFailed, markProcessed, recordInbound } from '../../jobs/inbound';
import { onOrderCreated, onOrderStatus, onProfileStatus, OrderCreatedEvent } from '../../orders/fulfilment';
import { signingString, verifySign } from './signature';

export const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

export async function receiveProviderWebhook(deps: Deps, body: any): Promise<{ status: number; reply: object; outcome: string }> {
  if (!body || typeof body !== 'object' || !body.data) return { status: 400, reply: { code: '1003', msg: 'bad request' }, outcome: 'malformed' };
  const valid = verifySign(body, config.provider.webhookSecret);
  const eventType = String(body.data.eventType ?? 'unknown');
  const { event, alreadyProcessed } = await recordInbound(deps.db, {
    source: 'PROVIDER',
    eventType,
    dedupeKey: dedupeKeyOf('PROVIDER', signingString(body)),
    payload: JSON.stringify(body),
    signatureValid: valid,
  });
  if (!valid) {
    await markProcessed(deps.db, event.id, 'rejected: bad signature');
    return { status: 401, reply: { code: '2001', msg: 'invalid sign' }, outcome: 'bad signature' };
  }
  if (alreadyProcessed) return { status: 200, reply: PROVIDER_ACK, outcome: 'duplicate delivery' };

  try {
    let outcome: string;
    switch (body.data.eventType) {
      case 1:
        outcome = await onOrderCreated(deps, body as OrderCreatedEvent);
        break;
      case 4:
        outcome = await onProfileStatus(deps, body.data.data ?? []);
        break;
      case 5:
        outcome = await onOrderStatus(deps, body.data.data ?? []);
        break;
      default:
        outcome = `ignored eventType ${eventType}`;
    }
    await markProcessed(deps.db, event.id, outcome);
    return { status: 200, reply: PROVIDER_ACK, outcome };
  } catch (e) {
    await markFailed(deps.db, event.id, (e as Error).message);
    return { status: 500, reply: { code: '2000', msg: 'retry later' }, outcome: `error: ${(e as Error).message}` };
  }
}
