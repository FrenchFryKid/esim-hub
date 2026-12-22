/**
 * Listing planner: groups provider products into channel listings.
 *
 * ## Model
 * Products are first split by destination × product type (the requirement). Inside one such
 * group, every product sits on a grid:
 *
 *              days →   1    2    3   ...  30
 *   data ↓  1GB/Day    p    p    p        p
 *           2GB/Day    p    p    p        p
 *           Unlimited  p    p    p        p
 *
 * A listing is a **rectangle** on that grid: a contiguous range of data options × a contiguous
 * range of day options. Rectangles give listings that read naturally to a buyer
 * ("1–3GB/Day, 4–12 Days"), fill both variation tiers with no holes in the variation
 * matrix (Shopee and Lazada expect a model for every tier combination), and make the
 * title easy to generate.
 *
 * ## Search
 * We look for the partition of the grid into rectangles that
 *   1. satisfies the channel's rules in every rectangle (SKU count, price ratio), and
 *   2. uses the **fewest listings**: each listing has its own reviews, ranking and
 *      upkeep on a marketplace, so fewer listings are better, then
 *   3. among those, prefers splitting by days over splitting by data (a traveller knows the
 *      trip length and compares data options side by side), then
 *   4. avoids tiny listings (penalty ∝ 1/size, so 30+30 beats 55+5).
 *
 * This is a guillotine partition solved by dynamic programming over all sub-rectangles
 * (≤ 7 data options × 30 day options -> ~13k rectangles, solved in milliseconds). A
 * single product is always a valid rectangle, so a solution always exists.
 */
import type { NormalizedProduct, ProductType } from '../catalogue/normalize';
import { ChannelRules, checkListingAgainstRules } from './rules';

export interface PlannedVariation {
  productCode: string;
  tier1Index: number;
  tier1Label: string;
  tier2Index: number;
  tier2Label: string;
  priceSen: number;
  netPriceUsdCents: number;
}

export interface PlannedListing {
  /** Stable identity of the listing on a channel, survives re-planning if the grouping holds. */
  groupKey: string;
  destinationId: string;
  destinationName: string;
  productType: ProductType;
  title: string;
  tier1Name: string;
  tier1Options: string[];
  tier2Name: string;
  tier2Options: string[];
  variations: PlannedVariation[];
  minPriceSen: number;
  maxPriceSen: number;
}

export interface DroppedProduct {
  productCode: string;
  reason: string;
}

export interface ListingPlan {
  channel: ChannelRules['channel'];
  rules: ChannelRules;
  listings: PlannedListing[];
  dropped: DroppedProduct[];
}

export interface PlanOptions {
  rules: ChannelRules;
  /** Selling price of a product on this channel, in sen. */
  priceSen: (p: NormalizedProduct) => number;
  /**
   * Optional curation: return a reason to leave a product off this channel, or null to keep it.
   * Applied before grouping.
   */
  exclude?: (p: NormalizedProduct) => string | null;
}

// ---------------------------------------------------------------------------------------

interface Rect {
  d0: number; // data index range [d0, d1]
  d1: number;
  t0: number; // day (time) index range [t0, t1]
  t1: number;
}

interface Solution {
  cost: number;
  rects: Rect[];
}

const LISTING_COST = 1_000_000; // 1st objective: number of listings
const DATA_SPLIT_COST = 1_000; //  2nd: prefer cutting by days rather than by data
const SMALL_LISTING_COST = 500; // 3rd: SMALL_LISTING_COST / size per listing

export function planChannel(products: NormalizedProduct[], opts: PlanOptions): ListingPlan {
  const dropped: DroppedProduct[] = [];
  const kept: NormalizedProduct[] = [];
  const byCell = new Map<string, NormalizedProduct>();
  for (const p of products) {
    const reason = opts.exclude?.(p) ?? null;
    if (reason) {
      dropped.push({ productCode: p.productCode, reason });
      continue;
    }
    // Two products for the same destination/type/data/days would be the same variation.
    // Keep the cheaper one; the other adds nothing for the buyer.
    const cell = `${p.destinationId}|${p.productType}|${p.dataKey}|${p.usageDays}`;
    const other = byCell.get(cell);
    if (other) {
      const [keep, drop] = other.netPriceUsdCents <= p.netPriceUsdCents ? [other, p] : [p, other];
      byCell.set(cell, keep);
      dropped.push({ productCode: drop.productCode, reason: `same plan as ${keep.productCode}, which is cheaper` });
    } else {
      byCell.set(cell, p);
    }
  }
  kept.push(...byCell.values());

  const groups = new Map<string, NormalizedProduct[]>();
  for (const p of kept) {
    const key = `${p.destinationId}|${p.productType}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(p);
  }

  const listings: PlannedListing[] = [];
  const sortedKeys = [...groups.keys()].sort(compareGroupKeys);
  for (const key of sortedKeys) {
    listings.push(...planGroup(groups.get(key)!, opts));
  }
  return { channel: opts.rules.channel, rules: opts.rules, listings, dropped };
}

function compareGroupKeys(a: string, b: string): number {
  const [da, ta] = a.split('|');
  const [db, tb] = b.split('|');
  if (da !== db) return da < db ? -1 : 1;
  // Day passes before data plans
  return ta === tb ? 0 : ta === 'DAILY_PACK' ? -1 : 1;
}

/** Plans one destination × product-type group. */
export function planGroup(products: NormalizedProduct[], opts: PlanOptions): PlannedListing[] {
  if (products.length === 0) return [];

  // Axes
  const dataAxis = uniqueBy(products, (p) => p.dataKey)
    .sort((a, b) => a.dataRank - b.dataRank)
    .map((p) => ({ key: p.dataKey, label: p.dataLabel }));
  const dayAxis = [...new Set(products.map((p) => p.usageDays))].sort((a, b) => a - b);
  const dIdx = new Map(dataAxis.map((d, i) => [d.key, i]));
  const tIdx = new Map(dayAxis.map((t, i) => [t, i]));

  // Grid (sparse: a cell may be empty if the provider does not sell that combination)
  const grid: (NormalizedProduct | undefined)[][] = dataAxis.map(() => dayAxis.map(() => undefined));
  const price: number[][] = dataAxis.map(() => dayAxis.map(() => 0));
  for (const p of products) {
    const i = dIdx.get(p.dataKey)!;
    const j = tIdx.get(p.usageDays)!;
    if (grid[i][j]) {
      // planChannel removes duplicates first; reaching this means planGroup was called directly.
      throw new Error(
        `Duplicate grid cell ${p.destinationId} ${p.dataLabel} ${p.usageDays}d: ${grid[i][j]!.productCode} / ${p.productCode}`,
      );
    }
    grid[i][j] = p;
    price[i][j] = opts.priceSen(p);
  }

  const memo = new Map<string, Solution>();
  const rectPrices = (r: Rect): number[] => {
    const out: number[] = [];
    for (let i = r.d0; i <= r.d1; i++) for (let j = r.t0; j <= r.t1; j++) if (grid[i][j]) out.push(price[i][j]);
    return out;
  };

  const solve = (r: Rect): Solution => {
    const k = `${r.d0},${r.d1},${r.t0},${r.t1}`;
    const cached = memo.get(k);
    if (cached) return cached;

    const prices = rectPrices(r);
    let best: Solution;
    if (prices.length === 0) {
      best = { cost: 0, rects: [] };
    } else if (checkListingAgainstRules(prices, opts.rules).ok) {
      best = { cost: LISTING_COST + SMALL_LISTING_COST / prices.length, rects: [r] };
    } else {
      best = { cost: Infinity, rects: [] };
      // Cut along days
      for (let c = r.t0; c < r.t1; c++) {
        const a = solve({ ...r, t1: c });
        const b = solve({ ...r, t0: c + 1 });
        if (a.cost + b.cost < best.cost) best = { cost: a.cost + b.cost, rects: [...a.rects, ...b.rects] };
      }
      // Cut along data (slightly penalised)
      for (let c = r.d0; c < r.d1; c++) {
        const a = solve({ ...r, d1: c });
        const b = solve({ ...r, d0: c + 1 });
        const cost = a.cost + b.cost + DATA_SPLIT_COST;
        if (cost < best.cost) best = { cost, rects: [...a.rects, ...b.rects] };
      }
    }
    memo.set(k, best);
    return best;
  };

  const solution = solve({ d0: 0, d1: dataAxis.length - 1, t0: 0, t1: dayAxis.length - 1 });

  const rects = [...solution.rects].sort((a, b) => a.d0 - b.d0 || a.t0 - b.t0);
  const sample = products[0];
  return rects.map((r) => {
    const dataOpts = dataAxis.slice(r.d0, r.d1 + 1);
    const dayOpts = dayAxis.slice(r.t0, r.t1 + 1);
    const variations: PlannedVariation[] = [];
    for (let i = r.d0; i <= r.d1; i++) {
      for (let j = r.t0; j <= r.t1; j++) {
        const p = grid[i][j];
        if (!p) continue;
        variations.push({
          productCode: p.productCode,
          tier1Index: i - r.d0,
          tier1Label: dataAxis[i].label,
          tier2Index: j - r.t0,
          tier2Label: dayLabel(dayAxis[j]),
          priceSen: price[i][j],
          netPriceUsdCents: p.netPriceUsdCents,
        });
      }
    }
    const prices = variations.map((v) => v.priceSen);
    return {
      groupKey: [
        sample.destinationId,
        sample.productType,
        `${dataOpts[0].key}..${dataOpts[dataOpts.length - 1].key}`,
        `${dayOpts[0]}..${dayOpts[dayOpts.length - 1]}`,
      ].join('|'),
      destinationId: sample.destinationId,
      destinationName: sample.destinationName,
      productType: sample.productType,
      title: listingTitle(sample.destinationName, sample.productType, dataOpts.map((d) => d.label), dayOpts),
      tier1Name: 'Data',
      tier1Options: dataOpts.map((d) => d.label),
      tier2Name: 'Days',
      tier2Options: dayOpts.map(dayLabel),
      variations,
      minPriceSen: Math.min(...prices),
      maxPriceSen: Math.max(...prices),
    };
  });
}

// ---------------------------------------------------------------------------------------
// Naming

export function dayLabel(days: number): string {
  return days === 1 ? '1 Day' : `${days} Days`;
}

function rangeLabel(first: string, last: string): string {
  return first === last ? first : `${first}–${last}`;
}

/**
 * "China eSIM Day Pass 1–3GB/Day, 4–12 Days"
 * "China eSIM Day Pass Unlimited, 3–20 Days"
 * "Thailand eSIM Data Plan 10–50GB, 3–30 Days"
 */
export function listingTitle(dest: string, type: ProductType, dataLabels: string[], days: number[]): string {
  const first = dataLabels[0];
  const last = dataLabels[dataLabels.length - 1];
  let data: string;
  if (type === 'DAILY_PACK') {
    const strip = (s: string) => s.replace('/Day', '');
    if (first === last) data = first;
    else if (last === 'Unlimited') data = `${strip(first)}/Day–Unlimited`;
    else data = `${rangeLabel(strip(first).replace('GB', ''), strip(last))}/Day`;
    data = `Day Pass ${data}`;
  } else {
    data = `Data Plan ${first === last ? first : `${first.replace('GB', '')}–${last}`}`;
  }
  const dayPart = days.length === 1 ? dayLabel(days[0]) : `${days[0]}–${days[days.length - 1]} Days`;
  return `${dest} eSIM ${data}, ${dayPart}`;
}

function uniqueBy<T>(xs: T[], key: (x: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const x of xs) if (!seen.has(key(x))) seen.set(key(x), x);
  return [...seen.values()];
}
