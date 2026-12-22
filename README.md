# eSIM Hub

eSIM product and order backend for our website, Shopee MY and Lazada MY.
TypeScript · Fastify · Prisma · SQLite · Vitest, plus a small admin UI.

## 1. Start from a clean machine

Needs **Node.js 20+** only. The database is a local SQLite file, and the provider, Shopee and Lazada are in-memory fakes by default, so no credentials are needed.

```bash
npm install
cp .env.example .env
npm run setup     # migrations + seed: 3 shops, 570 products, 55 listings
npm run dev       # API + admin UI on http://localhost:3000
npm test          # 65 tests
```

The UI's "Run demo" button needs `INTEGRATION_MODE=mock`: it plays the provider and Shopee itself. Its steps live in [`src/demo/runDemo.ts`](src/demo/runDemo.ts).

Env vars (see [`.env.example`](.env.example)):
- `DATABASE_URL`: the SQLite file.
- `ADMIN_TOKEN`: the Bearer token for `/api/admin/*`.
- `INTEGRATION_MODE`: `mock` (default) or `http`. `http` also needs the provider, Shopee and Lazada keys in the same file.

API routes: [`src/http/app.ts`](src/http/app.ts), also listed and testable in the admin UI's **API** tab.

**Auth:**
- `/api/admin/*` routes need `Authorization: Bearer <ADMIN_TOKEN>`; without it they return 401.
- `/api/website/*` routes have no auth in this version; in production they would sit behind the website's backend.
- `/webhooks/*` routes are checked by each sender's signature (provider, Shopee, Lazada) instead.

### Admin UI

After `npm run dev`, open **http://localhost:3000** ([`public/index.html`](public/index.html)). The admin token on the top right is prefilled with the `.env.example` default.

- **Demo:** "Run demo" walks through orders, webhooks, refunds, profit and the report, and links to the orders it creates.
- **Listings:** the Data × Days grid per country and type, coloured by listing, for each channel. Click a listing for its prices.
- **Orders:** every order; click one for its eSIMs, refunds and profit breakdown.
- **Report:** daily profit by channel.
- **API:** every endpoint, Swagger-style: what it does, its auth, an example, and "Try it" to send a request and see the response. A test fails if a route is missing from it.

The tabs only read data, except "Run demo" (adds demo orders) and "Try it" on endpoints that change data.

## 2. Why this stack

The brief fixes JavaScript/TypeScript and Prisma; everything else was a choice.

| Choice | Alternatives | Why this one |
|---|---|---|
| **TypeScript** | JavaScript | Many order/eSIM/refund states and money amounts; types catch wrong states and units at compile time. Prisma generates types from the schema for free. |
| **Fastify** | Express, NestJS, Hono | Express has no built-in schema validation and is slower. NestJS adds a lot of structure (modules, decorators, DI) for a small service. Hono is newer, with fewer Node plugins. Fastify is small and fast, and gives the raw request body needed to verify Shopee/Lazada webhook signatures. |
| **SQLite** (PostgreSQL in production) | PostgreSQL, MySQL | Postgres/MySQL need a server or Docker on the reviewer's machine. SQLite is one file, zero setup, and still has real transactions and unique constraints. The schema uses nothing SQLite-only, so moving to PostgreSQL is a one-line `provider` change. |
| **Prisma** | (required) | Also serves as the documented data model and migration history. |
| **zod** | Joi, class-validator, Fastify's JSON Schema | One schema gives both runtime validation and the TypeScript type, with no duplication. Joi has no type inference; class-validator needs classes and decorators. |
| **Vitest** | Jest, node:test | Runs TypeScript directly with no Babel/ts-jest setup, and is Jest-compatible. node:test has a thinner API. |
| **Database outbox** for background jobs | BullMQ + Redis, RabbitMQ, SQS | A queue service is one more thing to install and can get out of step with the database. Writing the job in the same transaction as the order means it is never lost; idempotency keys stop it running twice. Easy to swap for a queue later. |
| **Plain HTML UI** | React/Vue/Next.js | The UI is only a viewer for the reviewer. One static page served by Fastify needs no framework, no build step and no second server. |

Money is stored as integers (sen and US cents), never floats.

## 3. Database structure

Schema: [`prisma/schema.prisma`](prisma/schema.prisma).

```mermaid
erDiagram
  Destination ||--o{ ProviderProduct : "has"
  Shop ||--o{ Listing : "sells"
  Listing ||--o{ ListingVariation : "Data x Days"
  ProviderProduct ||--o{ ListingVariation : "1 per shop"
  Shop ||--o{ Order : "receives"
  Order ||--o{ OrderItem : ""
  OrderItem ||--o{ EsimUnit : "1 per quantity"
  EsimUnit ||--o{ ProviderPurchase : "order/create attempts"
  Order ||--o{ Refund : ""
  Refund ||--o{ RefundLine : "1 per eSIM"
  Order ||--o{ LedgerEntry : "profit = sum"
```

Also: `PricingConfig` (markup, FX), `PriceChange` (price history), `InboundEvent` (every webhook), `OutboxJob` (background jobs).

Why it is shaped this way:
- **One `EsimUnit` row per eSIM.** The provider sells one eSIM per call, and refunds and delivery are per eSIM too.
- **`ProviderPurchase`** saves the idempotency key *before* calling the provider, so a retry can never buy twice.
- **`ListingVariation`** is one provider product in one shop. The admin price override lives here, which gives each channel its own price.
- **`RefundLine`** keeps what the buyer got back (MYR) separate from what the provider credited us (USD).
- **`LedgerEntry`** records every money movement, so profit is a sum.
- **Unique constraints** block duplicates: one order per shop order id, one unit per quantity, one live refund per eSIM, one ledger entry per source.

## 4. Listing grouping

**All listings: [`LISTING-MAP.md`](LISTING-MAP.md)**, or the **Listings** tab in the admin UI. The file is already generated; re-run `npm run listings:map` only if the catalogue or channel rules change.

| Channel | Listings | Limits | Largest listing / widest price range |
|---|---|---|---|
| Shopee | 34 | ≤ 50 SKUs, ≤ 7× | 44 SKUs / 6.95× |
| Lazada | 11 | ≤ 60 SKUs | 60 SKUs |
| Website | 10 | none | 120 SKUs |

How:
- Products are split by country × type (day pass / data plan). Each group is a **Data × Days grid**.
- A listing is a **rectangle** on that grid: Tier 1 = Data, Tier 2 = Days, with no gaps.
- The planner ([`src/listings/planner.ts`](src/listings/planner.ts)) tries every way to cut each grid. It picks the **fewest listings** that meet the channel's limits, and prefers cutting by days, because buyers shop by trip length.
- **Shopee:** the 7× rule decides the split. Day passes are cut by trip length (e.g. 1–2, 3–5, 6–8, 9–15, 20–30 days), and data plans into 1–5GB and 10–50GB.
- **Lazada:** one listing per group, except Hong Kong day passes (120 SKUs), which are split into 1–15 and 16–30 days.
- **Website:** one listing per country × type.
- **No products dropped.** Dropping 1-day passes would save only 4 Shopee listings, and they are a real product.

## 5. Tests

```bash
npm test
```

65 tests. Each run uses a fresh temporary SQLite file.

- **Listings:** every product listed exactly once; every listing within its channel's limits.
- **Orders:** quantity 3 + 1 gives 4 eSIMs. Duplicate webhooks and pushes, timeouts and racing workers never buy or deliver twice.
- **Refunds:** before activation, after use, partial. A refunded eSIM is hidden, and no eSIM is refunded twice.
- **Pricing and profit:** overrides are pushed to Shopee/Lazada, the 7× guard works, profit and the report are correct.
- **Unit:** money maths and signatures.
- **API docs:** the UI's API tab documents exactly the routes the server registers.

## 6. Report

`GET /api/admin/reports/profit?from=&to=` (or the **Report** tab) gives **daily profit by channel** (with refund rate). I picked it because fees and prices differ per channel, so it shows where we actually make money after fees and refunds.

## 7. Assumptions

- Hong Kong "100GB/Day" products (codes ending `-Unlimited`) are sold as Unlimited.
- Shopee/Lazada API details follow their public docs. They were not tested on live shops.
- eSIM cost = the product's `netPrice` when the eSIM is issued. Failed purchases cost nothing.
- Provider refunds are manual: an admin records the credit per eSIM.
- Marketplace fees are estimates until the real payout data arrives.
- Delivery (email/chat) is a stub that logs what it would send.

## 8. Next steps

- Move to PostgreSQL with proper row locking for the worker.
- Scheduled polling for missed Shopee/Lazada orders and returns.
- Real delivery (email, marketplace chat).
- Buttons for admin actions (approve refunds, record provider credits, edit prices); today they are done through the API tab's "Try it".
- A proper admin login instead of the shared token.
- Terminate refunded eSIMs that are still in use.
- Alerts for low provider balance and failed purchases.
