import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalizeProduct, NormalizedProduct, ProviderProductInfo } from '../src/catalogue/normalize';
import { findPriceAnomalies } from '../src/listings/anomalies';
import { planChannel, listingTitle } from '../src/listings/planner';
import { CHANNEL_RULES, checkListingAgainstRules } from '../src/listings/rules';
import { defaultPriceSen } from '../src/pricing/money';

const raw: ProviderProductInfo[] = JSON.parse(readFileSync('data/provider-products.json', 'utf8')).data.list;
const products = raw.map(normalizeProduct);
const price = (p: NormalizedProduct) => defaultPriceSen(p.netPriceUsdCents, '4.00', '1.5');

describe('normalisation', () => {
  it('reads the catalogue into 5 destinations x 2 types', () => {
    expect(products).toHaveLength(570);
    const groups = new Set(products.map((p) => `${p.destinationId}|${p.productType}`));
    expect(groups.size).toBe(10);
    expect(new Set(products.map((p) => p.destinationId))).toEqual(new Set(['CN', 'TH', 'SG', 'VN', 'HK-MO']));
  });

  it('treats day passes without a daily cap, and HK "100GB/Day" (-Unlimited codes), as Unlimited', () => {
    const cn = products.find((p) => p.productCode === 'A-0047-ES-AU-K7-MQ-D-4D/60D-unlimited')!;
    expect(cn.dataKey).toBe('UNL');
    const hk = products.find((p) => p.productCode === 'A-0136-ES-AU-ab2-D-18D/60D-Unlimited')!;
    expect(hk.unlimited).toBe(true);
    expect(hk.dataLabel).toBe('Unlimited');
    const capped = products.find((p) => p.productCode === 'A-0136-ES-AU-ab2-D-13D/60D-1GB')!;
    expect(capped).toMatchObject({ unlimited: false, dataLabel: '1GB/Day', dailyHighSpeedMb: 1024 });
  });

  it('uses the pricing rule of the brief (2.88 USD -> RM 17.28)', () => {
    expect(defaultPriceSen(288, '4.00', '1.5')).toBe(1728);
  });
});

describe.each(['SHOPEE', 'LAZADA', 'WEBSITE'] as const)('%s grouping', (channel) => {
  const rules = CHANNEL_RULES[channel];
  const plan = planChannel(products, { rules, priceSen: price });

  it('lists every product exactly once', () => {
    const codes = plan.listings.flatMap((l) => l.variations.map((v) => v.productCode));
    expect(codes).toHaveLength(570);
    expect(new Set(codes).size).toBe(570);
    expect(plan.dropped).toHaveLength(0);
  });

  it('keeps every listing inside the channel limits', () => {
    for (const l of plan.listings) {
      const check = checkListingAgainstRules(l.variations.map((v) => v.priceSen), rules);
      expect(check.violations, l.title).toEqual([]);
    }
  });

  it('groups by destination and type only, and each listing is a full Data x Days grid', () => {
    for (const l of plan.listings) {
      const codes = new Set(l.variations.map((v) => v.productCode));
      const ps = products.filter((p) => codes.has(p.productCode));
      expect(new Set(ps.map((p) => `${p.destinationId}|${p.productType}`)).size).toBe(1);
      expect(l.variations).toHaveLength(l.tier1Options.length * l.tier2Options.length);
      const cells = new Set(l.variations.map((v) => `${v.tier1Index},${v.tier2Index}`));
      expect(cells.size).toBe(l.variations.length);
    }
  });
});

describe('listing counts', () => {
  it('website: one listing per destination and type', () => {
    expect(planChannel(products, { rules: CHANNEL_RULES.WEBSITE, priceSen: price }).listings).toHaveLength(10);
  });
  it('lazada: one listing per group, HK & Macau day passes split in two (120 > 60)', () => {
    const plan = planChannel(products, { rules: CHANNEL_RULES.LAZADA, priceSen: price });
    expect(plan.listings).toHaveLength(11);
    expect(plan.listings.filter((l) => l.destinationId === 'HK-MO' && l.productType === 'DAILY_PACK').map((l) => l.variations.length)).toEqual([60, 60]);
  });
  it('shopee: 34 listings', () => {
    expect(planChannel(products, { rules: CHANNEL_RULES.SHOPEE, priceSen: price }).listings).toHaveLength(34);
  });
});

describe('planner on a small grid', () => {
  const make = (dataKey: string, rank: number, days: number, usd: number): NormalizedProduct =>
    ({ ...products[0], productCode: `${dataKey}-${days}`, productType: 'DAILY_PACK', destinationId: 'XX', destinationName: 'Testland', dataKey, dataLabel: dataKey, dataRank: rank, usageDays: days, netPriceUsdCents: usd }) as NormalizedProduct;

  it('splits by days, not by data, when both give the same number of listings', () => {
    // 2 data options x 4 days; 7x range forces exactly one cut.
    const ps = [make('A', 1, 1, 100), make('A', 1, 2, 200), make('A', 1, 3, 600), make('A', 1, 4, 800), make('B', 2, 1, 150), make('B', 2, 2, 300), make('B', 2, 3, 700), make('B', 2, 4, 900)];
    const plan = planChannel(ps, { rules: CHANNEL_RULES.SHOPEE, priceSen: (p) => p.netPriceUsdCents });
    expect(plan.listings).toHaveLength(2);
    for (const l of plan.listings) expect(l.tier1Options).toEqual(['A', 'B']);
  });

  it('respects the SKU limit', () => {
    const ps = Array.from({ length: 70 }, (_, i) => make('A', 1, i + 1, 100));
    const plan = planChannel(ps, { rules: CHANNEL_RULES.LAZADA, priceSen: () => 100 });
    expect(plan.listings.map((l) => l.variations.length).sort()).toEqual([35, 35]); // balanced, not 60 + 10
  });

  it('drops a duplicate plan (same destination/type/data/days) and keeps the cheaper one', () => {
    const a = make('A', 1, 1, 100);
    const b = { ...make('A', 1, 1, 90), productCode: 'dup' };
    const plan = planChannel([a, b], { rules: CHANNEL_RULES.WEBSITE, priceSen: (p) => p.netPriceUsdCents });
    expect(plan.listings[0].variations.map((v) => v.productCode)).toEqual(['dup']);
    expect(plan.dropped).toEqual([{ productCode: 'A-1', reason: 'same plan as dup, which is cheaper' }]);
  });
});

describe('titles and anomalies', () => {
  it('builds readable titles', () => {
    expect(listingTitle('China', 'DAILY_PACK', ['1GB/Day', '2GB/Day', '3GB/Day'], [4, 5, 12])).toBe('China eSIM Day Pass 1–3GB/Day, 4–12 Days');
    expect(listingTitle('China', 'DAILY_PACK', ['Unlimited'], [3, 20])).toBe('China eSIM Day Pass Unlimited, 3–20 Days');
    expect(listingTitle('Thailand', 'DATA_PACK', ['10GB', '50GB'], [3, 30])).toBe('Thailand eSIM Data Plan 10–50GB, 3–30 Days');
  });

  it('flags the one dominated product in the catalogue (China 1GB: 7 days cheaper than 5 days)', () => {
    const a = findPriceAnomalies(products);
    expect(a).toHaveLength(1);
    expect(a[0].cheaper).toBe('A-0047-ES-AU-MQ-T-K7-7D/60D-1GB');
  });
});
