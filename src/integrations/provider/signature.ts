/**
 * Provider webhook signature (provider-api.md §7.5).
 *
 *  1. Take every field of the body except `sign`, skipping null or empty values.
 *  2. Flatten nested objects with dot paths (`data.orderInfo.iccid`).
 *  3. Build `key + value` strings and sort them ascending (ASCII).
 *  4. Join them and wrap with the secret: secret + joined + secret.
 *  5. sign = md5(...) as lowercase hex.
 *
 * ## Arrays (not specified by the provider: our rule)
 * Array elements are flattened with their zero-based index as a path segment in brackets:
 *     data.data[0].iccid,  data.data[0].iccidOrderList[0]
 * Why: it keeps every element (so no field of the event is left unsigned), it is unambiguous
 * (an object key can never contain "[0]"), and it is what common JSON flatteners produce
 * (e.g. Java's JsonFlattener, which a Java provider is likely to use). Empty arrays and empty
 * objects contribute nothing, like empty values. Because this is a guess, the rule is one
 * function (`flatten`) and the first eventType 4/5 webhook from the provider should be
 * checked against it before going live (eventType 1 has no arrays, so it is not affected).
 */
import { createHash, timingSafeEqual } from 'node:crypto';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export function flatten(value: Json, path: string, out: [string, string][]): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${path}[${i}]`, out));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) flatten(v, path ? `${path}.${k}` : k, out);
    return;
  }
  const s = String(value);
  if (s === '') return;
  out.push([path, s]);
}

export function signingString(body: Record<string, unknown>): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of Object.entries(body)) {
    if (k === 'sign') continue;
    flatten(v as Json, k, pairs);
  }
  // ASCII order of the concatenated "key+value" strings (§7.5 step 3)
  const parts = pairs.map(([k, v]) => k + v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return parts.join('');
}

export function computeSign(body: Record<string, unknown>, secret: string): string {
  return createHash('md5').update(secret + signingString(body) + secret, 'utf8').digest('hex');
}

export function verifySign(body: Record<string, unknown>, secret: string): boolean {
  const given = typeof body.sign === 'string' ? body.sign.toLowerCase() : '';
  const expected = computeSign(body, secret);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
