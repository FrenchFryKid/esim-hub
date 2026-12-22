import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { FastifyReply, FastifyRequest } from 'fastify';
import { Prisma } from '@prisma/client';
import { z, ZodError } from 'zod';
import { config } from '../config';
import type { Deps } from '../deps';
import { syncCatalogue } from '../catalogue/sync';
import { PriceMismatchError, placeWebsiteOrder, requestWebsiteRefund } from '../channels/website';
import { receiveShopeePush } from '../channels/shopee';
import { receiveLazadaPush } from '../channels/lazada';
import { receiveProviderWebhook } from '../integrations/provider/webhook';
import { orderView } from '../orders/fulfilment';
import { UnknownSkuError } from '../orders/ingest';
import { orderProfit } from '../finance/profit';
import { buildPlan } from '../listings/persist';
import { effectivePriceSen, getPricing, PriceRuleError, setVariationPrice, updatePricing } from '../pricing/service';
import { formatSen, parseMoneyToMinor } from '../pricing/money';
import { approveRefund, recordProviderCredit, RefundError, rejectRefund } from '../refunds/service';
import { profitByDayAndChannel } from '../reports/profitReport';
import { runWorkerOnce, whileWorkerPaused } from '../jobs/worker';
import { demoMocks, runDemo } from '../demo/runDemo';

const money = z.string().regex(/^\d+(\.\d{1,2})?$/, 'amount like "12.34"');

const UI_FILE = join(__dirname, '../../public/index.html');

type RouteInfo = { method: string; url: string };
const ROUTES = new WeakMap<object, RouteInfo[]>();
/** Every route the app registered (complete once the app is ready). */
export const registeredRoutes = (app: object): RouteInfo[] => ROUTES.get(app) ?? [];

export function buildApp(deps: Deps, opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? process.env.NODE_ENV !== 'test' });

  // Every route, as registered: the UI's API tab lists them and flags any it has no docs for.
  const routes: RouteInfo[] = [];
  ROUTES.set(app, routes);
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') routes.push({ method, url: r.url });
  });

  // Keep the raw body: marketplace push signatures are computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      done(null, body === '' ? {} : JSON.parse(body as string));
    } catch (e) {
      done(e as Error, undefined);
    }
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'validation', issues: err.issues });
    if (err instanceof PriceRuleError) return reply.status(422).send({ error: 'channel_rule', message: err.message, violations: err.violations });
    if (err instanceof RefundError || err instanceof PriceMismatchError || err instanceof UnknownSkuError) return reply.status(422).send({ error: err.constructor.name, message: err.message });
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return reply.status(404).send({ error: 'not_found' });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal' });
  });

  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers.authorization !== `Bearer ${config.adminToken}`) return reply.status(401).send({ error: 'unauthorized' });
  };

  app.get('/health', async () => ({ ok: true }));
  app.get('/api/routes', async () => routes);

  // Admin UI: one static page that calls the API below (public/index.html).
  app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(readFileSync(UI_FILE, 'utf8')));

  // ── Website ────────────────────────────────────────────────────────────
  app.post('/api/website/orders', async (req, reply) => {
    const body = z
      .object({
        websiteOrderId: z.string().min(1).max(60),
        buyer: z.object({ name: z.string().optional(), email: z.string().email() }),
        items: z.array(z.object({ sku: z.string(), quantity: z.number().int().min(1).max(20) })).min(1),
        amountPaid: money,
        paidAt: z.string().datetime().optional(),
      })
      .parse(req.body);
    const r = await placeWebsiteOrder(deps, body);
    return reply.status(r.created ? 201 : 200).send(await orderView(deps, r.orderId));
  });

  app.get('/api/website/orders/:orderNo', async (req) => {
    const { orderNo } = req.params as { orderNo: string };
    const order = await deps.db.order.findUniqueOrThrow({ where: { orderNo } });
    return orderView(deps, order.id);
  });

  app.post('/api/website/orders/:orderNo/refunds', async (req, reply) => {
    const { orderNo } = req.params as { orderNo: string };
    const body = z.object({ requestId: z.string().min(1).max(60), unitIds: z.array(z.string()).optional(), reason: z.string().max(500).optional() }).parse(req.body);
    const refund = await requestWebsiteRefund(deps, orderNo, body);
    return reply.status(201).send(refund);
  });

  // ── Webhooks ───────────────────────────────────────────────────────────
  app.post('/webhooks/provider', async (req, reply) => {
    const r = await receiveProviderWebhook(deps, req.body);
    return reply.status(r.status).send(r.reply);
  });
  app.post('/webhooks/shopee', async (req, reply) => {
    const r = await receiveShopeePush(deps, (req as any).rawBody ?? '', req.headers.authorization);
    return reply.status(r.status).send(r.status === 200 ? {} : { error: r.outcome });
  });
  app.post('/webhooks/lazada', async (req, reply) => {
    const r = await receiveLazadaPush(deps, (req as any).rawBody ?? '', req.headers.authorization);
    return reply.status(r.status).send(r.status === 200 ? {} : { error: r.outcome });
  });

  // ── Admin ──────────────────────────────────────────────────────────────
  app.register(async (a) => {
    a.addHook('onRequest', admin);

    a.get('/api/admin/listings', async (req) => {
      const { channel } = z.object({ channel: z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']) }).parse(req.query);
      const cfg = await getPricing(deps.db);
      const listings = await deps.db.listing.findMany({
        where: { shop: { channel } },
        include: { destination: true, variations: { include: { product: true }, orderBy: [{ tier1Index: 'asc' }, { tier2Index: 'asc' }] } },
        orderBy: { groupKey: 'asc' },
      });
      return listings.map((l) => ({
        id: l.id,
        title: l.title,
        destination: l.destination.name,
        productType: l.productType,
        status: l.status,
        externalItemId: l.externalItemId,
        tiers: [l.tier1Name, l.tier2Name],
        variations: l.variations.map((v) => ({
          id: v.id,
          sku: v.sellerSku,
          options: [v.tier1Label, v.tier2Label],
          price: formatSen(effectivePriceSen(v, v.product.netPriceUsdCents, cfg)),
          overridden: v.priceOverrideSen !== null,
          costUsd: formatSen(v.product.netPriceUsdCents),
        })),
      }));
    });

    a.get('/api/admin/listings/plan', async (req) => {
      const { channel } = z.object({ channel: z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']) }).parse(req.query);
      return buildPlan(deps.db, channel);
    });

    a.put('/api/admin/variations/:id/price', async (req) => {
      const { id } = req.params as { id: string };
      const { price } = z.object({ price: money.nullable() }).parse(req.body);
      const r = await setVariationPrice(deps, id, price === null ? null : parseMoneyToMinor(price), 'admin');
      return { variationId: r.variationId, price: formatSen(r.priceSen) };
    });

    a.put('/api/admin/pricing', async (req) => {
      const body = z.object({ markup: z.string(), usdToMyr: z.string() }).parse(req.body);
      return updatePricing(deps, body);
    });

    a.get('/api/admin/orders', async () => {
      const orders = await deps.db.order.findMany({
        orderBy: { placedAt: 'desc' },
        take: 100,
        include: { ledger: { select: { amountSen: true, estimated: true } }, items: { select: { quantity: true } }, refunds: { select: { id: true } } },
      });
      return orders.map((o) => ({
        orderNo: o.orderNo,
        channel: o.channel,
        status: o.status,
        buyer: o.buyerName ?? o.buyerEmail,
        placedAt: o.placedAt,
        esims: o.items.reduce((s, i) => s + i.quantity, 0),
        refunds: o.refunds.length,
        buyerPaid: formatSen(o.itemsTotalSen),
        profit: formatSen(o.ledger.reduce((s, e) => s + e.amountSen, 0)),
        provisional: o.ledger.some((e) => e.estimated),
      }));
    });

    a.get('/api/admin/orders/:orderNo', async (req) => {
      const { orderNo } = req.params as { orderNo: string };
      const order = await deps.db.order.findUniqueOrThrow({
        where: { orderNo },
        include: { refunds: { include: { lines: true } }, items: { orderBy: { lineNo: 'asc' }, include: { units: { orderBy: { unitIndex: 'asc' } } } } },
      });
      // Admins see every eSIM, including refunded ones the buyer no longer sees.
      const units = order.items.flatMap((i) =>
        i.units.map((u) => ({
          unitId: u.id,
          lineNo: i.lineNo,
          unitIndex: u.unitIndex,
          productCode: u.productCode,
          status: u.status,
          iccid: u.iccid,
          qrCode: u.qrCode,
          providerOrderNo: u.providerOrderNo,
          providerOrderStatus: u.providerOrderStatus,
          costUsd: u.costUsdCents === null ? null : formatSen(u.costUsdCents),
          attempts: u.attemptCount,
          failureReason: u.failureReason,
          issuedAt: u.issuedAt,
          deliveredAt: u.deliveredAt,
          revokedAt: u.revokedAt,
        })),
      );
      return { ...(await orderView(deps, order.id)), placedAt: order.placedAt, buyer: order.buyerName ?? order.buyerEmail, channelStatus: order.channelStatus, units, refunds: order.refunds };
    });

    a.get('/api/admin/orders/:orderNo/profit', async (req) => {
      const { orderNo } = req.params as { orderNo: string };
      const order = await deps.db.order.findUniqueOrThrow({ where: { orderNo } });
      return orderProfit(deps.db, order.id);
    });

    a.post('/api/admin/refunds/:id/approve', async (req) => {
      const { id } = req.params as { id: string };
      const body = z.object({ lines: z.record(money).optional() }).parse(req.body ?? {});
      const lines = body.lines ? Object.fromEntries(Object.entries(body.lines).map(([k, v]) => [k, parseMoneyToMinor(v)])) : undefined;
      return approveRefund(deps, id, lines);
    });

    a.post('/api/admin/refunds/:id/reject', async (req) => {
      const { id } = req.params as { id: string };
      return rejectRefund(deps, id);
    });

    a.put('/api/admin/refund-lines/:id/provider-credit', async (req) => {
      const { id } = req.params as { id: string };
      const body = z.object({ amountUsd: money, note: z.string().max(500).optional() }).parse(req.body);
      return recordProviderCredit(deps, id, parseMoneyToMinor(body.amountUsd), 'admin', body.note);
    });

    a.get('/api/admin/reports/profit', async (req) => {
      const q = z.object({ from: z.string().date(), to: z.string().date() }).parse(req.query);
      // Inclusive Malaysia-time dates -> UTC instants
      const from = new Date(`${q.from}T00:00:00+08:00`);
      const to = new Date(new Date(`${q.to}T00:00:00+08:00`).getTime() + 86400_000);
      return profitByDayAndChannel(deps.db, from, to);
    });

    a.post('/api/admin/catalogue/sync', async () => syncCatalogue(deps));
    a.post('/api/admin/jobs/run', async () => runWorkerOnce(deps));

    // The demo walkthrough (src/demo/runDemo.ts). Only with the in-memory fakes: it plays the provider and Shopee.
    a.post('/api/admin/demo/run', async (_req, reply) => {
      const mocks = demoMocks(deps);
      if (!mocks) return reply.status(409).send({ error: 'The demo needs INTEGRATION_MODE=mock' });
      return { steps: await whileWorkerPaused(() => runDemo(app, deps, mocks)) };
    });
  });

  return app;
}
