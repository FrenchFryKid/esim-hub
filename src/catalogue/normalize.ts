/**
 * Turns the provider's raw ProductInfo into the attributes we group and sell by.
 *
 * The provider catalogue is flat: 570 products, each its own row. To build
 * listings we need three things per product:
 *   - a destination   (CN, TH, ... or a multi-country bundle such as HK-MO)
 *   - a data option   (1GB/day, Unlimited, 10GB ...) -> variation tier 1
 *   - a day option    (usagePeriod)                  -> variation tier 2
 */

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

/** Shape of one item in the provider's `products/list` response (§4.1). */
export interface ProviderProductInfo {
  productCode: string;
  productName: string;
  productType: ProductType;
  countryCodeList: string[];
  mccList?: string[];
  netPrice: number;
  periodType?: number;
  usagePeriod: number;
  validityPeriod: number;
  dataLimited: 'Y' | 'N';
  dataTotal?: number;
  dataUnit?: string;
  highSpeed?: string;
  limitSpeed?: string;
  activeType: string;
  ruleDesc?: string;
  cardType?: string;
  lastModifiedTime?: string;
}

export interface NormalizedProduct {
  productCode: string;
  name: string;
  productType: ProductType;
  destinationId: string;
  destinationName: string;
  countryCodes: string[];
  netPriceUsdCents: number;
  usageDays: number;
  validityDays: number;
  dataLimited: boolean;
  /** DATA_PACK: total allowance in MB. */
  dataTotalMb: number | null;
  /** DAILY_PACK: high-speed allowance per day in MB (null when unlimited). */
  dailyHighSpeedMb: number | null;
  /** DAILY_PACK sold as "Unlimited" (incl. fair-usage plans, see isUnlimited). */
  unlimited: boolean;
  /** Key and label of the data option, e.g. "D1024" / "1GB/Day", "UNL" / "Unlimited". */
  dataKey: string;
  dataLabel: string;
  /** Sort weight of the data option (MB; unlimited sorts last). */
  dataRank: number;
  activeType: string;
  periodType: number | null;
  cardType: string | null;
  limitSpeed: string | null;
  ruleDesc: string | null;
  providerModifiedAt: Date | null;
}

const DESTINATION_NAMES: Record<string, string> = {
  CN: 'China',
  TH: 'Thailand',
  SG: 'Singapore',
  VN: 'Vietnam',
  'HK-MO': 'Hong Kong & Macau',
};

export function destinationIdOf(countryCodes: string[]): string {
  return [...countryCodes].map((c) => c.toUpperCase()).sort().join('-');
}

export function destinationNameOf(p: Pick<ProviderProductInfo, 'countryCodeList' | 'productName'>): string {
  const id = destinationIdOf(p.countryCodeList);
  if (DESTINATION_NAMES[id]) return DESTINATION_NAMES[id];
  // Fallback for destinations we have not mapped yet: "[eSIM] Japan 1GB/Day ..." -> "Japan"
  const m = p.productName.replace(/^\[eSIM\]\s*/, '').match(/^(.*?)\s+(\d+(\.\d+)?(MB|GB)|Unlimited)/i);
  return m ? m[1] : id;
}

/** "1GB" -> 1024, "500MB" -> 500. Returns null when unparsable. */
export function parseSizeMb(s: string | undefined | null): number | null {
  if (!s) return null;
  const m = s.trim().match(/^(\d+(?:\.\d+)?)\s*(MB|GB|TB)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toUpperCase();
  return Math.round(unit === 'TB' ? n * 1024 * 1024 : unit === 'GB' ? n * 1024 : n);
}

/**
 * Day passes are "unlimited" when the provider says so. Three signals are used, because the
 * catalogue is not consistent about it:
 *  - no `highSpeed` value at all ("Unlimited data every day")       e.g. CN/TH/SG/VN
 *  - the product code ends with "unlimited" (case-insensitive)      e.g. HK-MO "100GB/Day"
 *  - the rule description says unlimited
 * Hong Kong & Macau's top tier is named "100GB/Day" but its product code says
 * "-Unlimited": it is the provider's unlimited plan with a 100GB/day fair-usage cap. We sell
 * it in the same "Unlimited" slot as the other destinations and mention the cap in the
 * listing description, so buyers can compare destinations like for like.
 */
export function isUnlimited(p: ProviderProductInfo): boolean {
  if (p.productType !== 'DAILY_PACK') return false;
  if (!p.highSpeed) return true;
  if (/unlimited$/i.test(p.productCode)) return true;
  return /unlimited/i.test(p.ruleDesc ?? '');
}

export function usdToCents(usd: number): number {
  return Math.round(usd * 100);
}

function formatGb(mb: number): string {
  return mb % 1024 === 0 ? `${mb / 1024}GB` : `${mb}MB`;
}

export function normalizeProduct(p: ProviderProductInfo): NormalizedProduct {
  const unlimited = isUnlimited(p);
  const dailyHighSpeedMb = p.productType === 'DAILY_PACK' ? parseSizeMb(p.highSpeed) : null;
  const dataTotalMb =
    p.productType === 'DATA_PACK' && p.dataTotal != null
      ? parseSizeMb(`${p.dataTotal}${p.dataUnit ?? 'GB'}`)
      : null;

  let dataKey: string;
  let dataLabel: string;
  let dataRank: number;
  if (p.productType === 'DAILY_PACK') {
    if (unlimited) {
      dataKey = 'UNL';
      dataLabel = 'Unlimited';
      dataRank = Number.MAX_SAFE_INTEGER;
    } else {
      if (dailyHighSpeedMb == null) throw new Error(`Cannot read daily allowance of ${p.productCode}`);
      dataKey = `D${dailyHighSpeedMb}`;
      dataLabel = `${formatGb(dailyHighSpeedMb)}/Day`;
      dataRank = dailyHighSpeedMb;
    }
  } else {
    if (dataTotalMb == null) throw new Error(`Cannot read data allowance of ${p.productCode}`);
    dataKey = `T${dataTotalMb}`;
    dataLabel = formatGb(dataTotalMb);
    dataRank = dataTotalMb;
  }

  return {
    productCode: p.productCode,
    name: p.productName,
    productType: p.productType,
    destinationId: destinationIdOf(p.countryCodeList),
    destinationName: destinationNameOf(p),
    countryCodes: [...p.countryCodeList].sort(),
    netPriceUsdCents: usdToCents(p.netPrice),
    usageDays: p.usagePeriod,
    validityDays: p.validityPeriod,
    dataLimited: p.dataLimited === 'Y',
    dataTotalMb,
    dailyHighSpeedMb: unlimited ? null : dailyHighSpeedMb,
    unlimited,
    dataKey,
    dataLabel,
    dataRank,
    activeType: p.activeType,
    periodType: p.periodType ?? null,
    cardType: p.cardType ?? null,
    limitSpeed: p.limitSpeed ?? null,
    ruleDesc: p.ruleDesc ?? null,
    providerModifiedAt: p.lastModifiedTime ? new Date(p.lastModifiedTime) : null,
  };
}
