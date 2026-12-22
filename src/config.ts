/** All runtime configuration, read once from the environment (see .env.example). */
function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing environment variable ${name}`);
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : Number(v);
}

export const config = {
  port: num('PORT', 3000),
  adminToken: env('ADMIN_TOKEN', 'dev-admin-token'),

  /** "mock" uses in-memory fakes for the provider/Shopee/Lazada; "http" calls the real APIs. */
  integrationMode: env('INTEGRATION_MODE', 'mock') as 'mock' | 'http',

  provider: {
    baseUrl: env('PROVIDER_BASE_URL', 'https://provider.example.com/openapi'),
    accountId: env('PROVIDER_ACCOUNT_ID', 'CHANNEL_001'),
    secret: env('PROVIDER_SECRET', 'dev-provider-secret'),
    /** Secret used to sign webhooks (§7.5). The spec calls it "the secret"; assumed to be the API secret. */
    webhookSecret: env('PROVIDER_WEBHOOK_SECRET', env('PROVIDER_SECRET', 'dev-provider-secret')),
    catalogueFile: env('PROVIDER_CATALOGUE_FILE', 'data/provider-products.json'),
  },

  shopee: {
    baseUrl: env('SHOPEE_BASE_URL', 'https://partner.shopeemobile.com'),
    partnerId: env('SHOPEE_PARTNER_ID', '1000001'),
    partnerKey: env('SHOPEE_PARTNER_KEY', 'dev-shopee-key'),
    shopId: env('SHOPEE_SHOP_ID', '2000001'),
    accessToken: env('SHOPEE_ACCESS_TOKEN', 'dev-shopee-token'),
    /** The exact public URL Shopee pushes to; part of the push signature. */
    pushUrl: env('SHOPEE_PUSH_URL', 'http://localhost:3000/webhooks/shopee'),
    /** Used only until the real escrow amount is known. */
    estimatedFeePct: num('SHOPEE_ESTIMATED_FEE_PCT', 12),
  },

  lazada: {
    baseUrl: env('LAZADA_BASE_URL', 'https://api.lazada.com.my/rest'),
    appKey: env('LAZADA_APP_KEY', '100001'),
    appSecret: env('LAZADA_APP_SECRET', 'dev-lazada-secret'),
    accessToken: env('LAZADA_ACCESS_TOKEN', 'dev-lazada-token'),
    sellerId: env('LAZADA_SELLER_ID', '3000001'),
    estimatedFeePct: num('LAZADA_ESTIMATED_FEE_PCT', 10),
  },

  website: {
    /** Payment gateway fee on website orders, % of the amount paid. */
    paymentFeePct: num('WEBSITE_PAYMENT_FEE_PCT', 2.5),
  },

  fulfilment: {
    /** How many `order/create` attempts (each with its own idempotency key) before a unit is FAILED. */
    maxAttempts: num('FULFILMENT_MAX_ATTEMPTS', 3),
    /** A unit stuck in PURCHASING this long (e.g. the process died mid-call) is retried with the same key. */
    stalePurchasingMs: num('FULFILMENT_STALE_MS', 120_000),
  },
};
