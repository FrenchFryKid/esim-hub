import type { NormalizedProduct } from '../catalogue/normalize';

export interface PriceAnomaly {
  cheaper: string;
  than: string;
  detail: string;
}

/**
 * Finds "dominated" products: one that gives more (more days, or more data) for less money than
 * another in the same destination/type. Nobody should buy the dominated one, and a buyer who
 * notices may lose trust in the listing. We keep them listed (the provider sells them) but
 * report them so an admin can override the price.
 */
export function findPriceAnomalies(products: NormalizedProduct[]): PriceAnomaly[] {
  const out: PriceAnomaly[] = [];
  const groups = new Map<string, NormalizedProduct[]>();
  for (const p of products) {
    const k = `${p.destinationId}|${p.productType}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(p);
  }
  for (const list of groups.values()) {
    for (const a of list) {
      for (const b of list) {
        if (a === b) continue;
        const moreDays = a.dataKey === b.dataKey && a.usageDays > b.usageDays;
        const moreData = a.usageDays === b.usageDays && a.dataRank > b.dataRank;
        if ((moreDays || moreData) && a.netPriceUsdCents < b.netPriceUsdCents) {
          out.push({
            cheaper: a.productCode,
            than: b.productCode,
            detail: `${a.destinationName} ${a.dataLabel} ${a.usageDays}d costs $${(a.netPriceUsdCents / 100).toFixed(2)}, less than ${b.dataLabel} ${b.usageDays}d at $${(b.netPriceUsdCents / 100).toFixed(2)}`,
          });
        }
      }
    }
  }
  return out;
}
