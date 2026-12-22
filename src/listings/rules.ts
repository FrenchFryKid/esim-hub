export type ChannelCode = 'WEBSITE' | 'SHOPEE' | 'LAZADA';

/**
 * What a channel allows inside one listing. `null` = no limit.
 *
 *   | Limit                               | Shopee MY | Lazada MY | Website |
 *   |-------------------------------------|-----------|-----------|---------|
 *   | Variation tiers per listing         | 2         | 2         | 2 (our choice) |
 *   | Variations (SKUs) per listing       | 50        | 60        | none    |
 *   | Highest price ÷ lowest price        | ≤ 7×      | none      | none    |
 */
export interface ChannelRules {
  channel: ChannelCode;
  maxTiers: number;
  maxSkusPerListing: number | null;
  maxPriceRatio: number | null;
}

export const CHANNEL_RULES: Record<ChannelCode, ChannelRules> = {
  WEBSITE: { channel: 'WEBSITE', maxTiers: 2, maxSkusPerListing: null, maxPriceRatio: null },
  SHOPEE: { channel: 'SHOPEE', maxTiers: 2, maxSkusPerListing: 50, maxPriceRatio: 7 },
  LAZADA: { channel: 'LAZADA', maxTiers: 2, maxSkusPerListing: 60, maxPriceRatio: null },
};

export interface RuleCheck {
  ok: boolean;
  violations: string[];
}

/** Checks one listing (its variation prices, in sen) against a channel's rules. */
export function checkListingAgainstRules(pricesSen: number[], rules: ChannelRules): RuleCheck {
  const violations: string[] = [];
  if (rules.maxSkusPerListing != null && pricesSen.length > rules.maxSkusPerListing) {
    violations.push(`${pricesSen.length} variations > ${rules.maxSkusPerListing} allowed on ${rules.channel}`);
  }
  if (pricesSen.some((p) => p <= 0)) violations.push('every variation needs a price above 0');
  if (rules.maxPriceRatio != null && pricesSen.length > 0) {
    const min = Math.min(...pricesSen);
    const max = Math.max(...pricesSen);
    // Compare max ≤ ratio × min in integers to avoid floating point at the boundary.
    if (min > 0 && max > rules.maxPriceRatio * min) {
      violations.push(
        `price range ${(max / min).toFixed(2)}× > ${rules.maxPriceRatio}× allowed on ${rules.channel}`,
      );
    }
  }
  return { ok: violations.length === 0, violations };
}
