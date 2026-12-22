/**
 * Money helpers.
 *
 * All amounts are stored as integers in minor units:
 *   - MYR in sen        (RM 17.28 -> 1728)
 *   - USD in cents      ($2.88    -> 288)
 * Rates (markup, USD->MYR) are kept as decimal strings ("1.5", "4.00") and applied with
 * BigInt arithmetic so no binary floating point ever touches a price.
 */

const SCALE = 1_000_000n; // 6 decimal places for rates

/** "4.00" -> 4_000_000n (scaled by 1e6). Throws on anything that is not a plain decimal. */
export function parseRate(rate: string | number): bigint {
  const s = String(rate).trim();
  const m = s.match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) throw new Error(`Invalid rate "${s}" (expected a positive decimal with ≤6 places)`);
  const frac = (m[2] ?? '').padEnd(6, '0');
  return BigInt(m[1]) * SCALE + BigInt(frac);
}

/** Integer division rounding half away from zero. */
function divRound(n: bigint, d: bigint): bigint {
  const neg = n < 0n !== d < 0n;
  const an = n < 0n ? -n : n;
  const ad = d < 0n ? -d : d;
  const q = (an * 2n + ad) / (ad * 2n);
  return neg ? -q : q;
}

/** USD cents -> MYR sen at the given rate (e.g. "4.00"). */
export function usdCentsToSen(usdCents: number, usdToMyr: string): number {
  return Number(divRound(BigInt(usdCents) * parseRate(usdToMyr), SCALE));
}

/** Default selling price: cost (USD) × FX × markup, rounded to the sen. */
export function defaultPriceSen(netUsdCents: number, usdToMyr: string, markup: string): number {
  return Number(divRound(BigInt(netUsdCents) * parseRate(usdToMyr) * parseRate(markup), SCALE * SCALE));
}

/** 1728 -> "17.28" */
export function formatSen(sen: number): string {
  const neg = sen < 0;
  const a = Math.abs(sen);
  return `${neg ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
}

/** "17.28" | 17.28 -> 1728. Rejects more than 2 decimals. */
export function parseMoneyToMinor(v: string | number): number {
  const s = typeof v === 'number' ? v.toFixed(2) : v.trim();
  const m = s.match(/^(-)?(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error(`Invalid amount "${v}"`);
  const minor = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -minor : minor;
}
