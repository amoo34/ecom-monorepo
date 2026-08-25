import { createLogger } from '@saga/observability';
import { createService, envInt, installCrashHandlers, SERVICE_URLS } from '@saga/shared';
import { forwardTo } from './proxy.js';

const SERVICE_NAME = 'api-gateway';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

const service = createService({ name: SERVICE_NAME, port: envInt('PORT', 3000), logger });

/**
 * CORS — because the browser client lives somewhere else.
 *
 * The control panel is served from apps/control-panel on :3007. The browser
 * treats :3007 and :3000 as different origins and, by default, refuses to let
 * a page from one read responses from the other. That is the Same-Origin
 * Policy, and it is doing its job: without it, any website you visited could
 * read your responses from any API you happen to be logged into.
 *
 * So the gateway has to explicitly opt in. Three headers matter:
 *
 *   Allow-Origin    which origins may read our responses
 *   Allow-Headers   which request headers we accept — 'content-type:
 *                   application/json' alone is enough to trigger a preflight
 *   Expose-Headers  which RESPONSE headers JavaScript may read. Without this
 *                   the panel could not read x-correlation-id, because CORS
 *                   hides all but a handful of headers by default.
 *
 * The OPTIONS branch answers the PREFLIGHT: for anything beyond a simple GET,
 * the browser first asks "would you allow this?" before sending the real
 * request. Watch the network tab — you will see OPTIONS then POST.
 *
 * The wide-open origin below is fine for a local lab and wrong for production,
 * where you name the exact origins you trust.
 */
service.app.use((req, res, next) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,idempotency-key,x-correlation-id,x-request-id');
  res.setHeader('access-control-expose-headers', 'x-correlation-id,x-request-id');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

/**
 * The routing table, written out in full.
 *
 * No service discovery, no dynamic registry, no sidecar. Just a list of which
 * path belongs to which service, because the point of this project is that
 * you can SEE the topology. When something goes wrong at 3am you want to be
 * able to read the map, not query it.
 *
 * Read this table as a statement of ownership. `/products` is inventory's, not
 * because of a config choice, but because inventory-service is the only
 * process on earth with credentials for the database that holds products.
 */
const ROUTES: Array<{ prefix: string; target: string; baseUrl: string }> = [
  { prefix: '/orders', target: 'order-service', baseUrl: SERVICE_URLS.order },
  { prefix: '/products', target: 'inventory-service', baseUrl: SERVICE_URLS.inventory },
  { prefix: '/inventory', target: 'inventory-service', baseUrl: SERVICE_URLS.inventory },
  { prefix: '/catalog', target: 'inventory-service', baseUrl: SERVICE_URLS.inventory },
  { prefix: '/reservations', target: 'inventory-service', baseUrl: SERVICE_URLS.inventory },
  { prefix: '/payments', target: 'payment-service', baseUrl: SERVICE_URLS.payment },
  { prefix: '/refunds', target: 'payment-service', baseUrl: SERVICE_URLS.payment },
  { prefix: '/shipments', target: 'shipping-service', baseUrl: SERVICE_URLS.shipping },
  { prefix: '/notifications', target: 'notification-service', baseUrl: SERVICE_URLS.notification },
  // Phase 4. Until the orchestrator exists, this returns a clear 503 naming
  // the service, which is exactly what it should do.
  { prefix: '/sagas', target: 'saga-orchestrator', baseUrl: SERVICE_URLS.saga },
];

for (const route of ROUTES) {
  service.app.use(route.prefix, forwardTo({ target: route.target, baseUrl: route.baseUrl, logger }));
}

/**
 * GET /system/health -- fan out to every service.
 *
 * A composite health check is itself a small distributed-systems lesson: the
 * answer is never a boolean. Five services means up to 2^5 states, and the
 * useful response tells you WHICH ones are down, not merely that "the system"
 * is unwell.
 *
 * Promise.allSettled, not Promise.all: one dead service must not prevent us
 * reporting on the other four. `all` would hide four answers to report one
 * failure -- the exact opposite of what an operator needs.
 */
service.app.get('/system/health', async (_req, res) => {
  const targets = [
    { name: 'order-service', url: SERVICE_URLS.order },
    { name: 'inventory-service', url: SERVICE_URLS.inventory },
    { name: 'payment-service', url: SERVICE_URLS.payment },
    { name: 'shipping-service', url: SERVICE_URLS.shipping },
    { name: 'notification-service', url: SERVICE_URLS.notification },
    { name: 'saga-orchestrator', url: SERVICE_URLS.saga },
  ];

  const results = await Promise.allSettled(
    targets.map(async (t) => {
      const response = await fetch(`${t.url}/health`, { signal: AbortSignal.timeout(2_000) });
      return { ...t, status: response.status, body: await response.json() };
    }),
  );

  const services = results.map((result, index) => {
    const target = targets[index]!;
    if (result.status === 'rejected') {
      return {
        service: target.name,
        url: target.url,
        reachable: false,
        // saga-orchestrator being down is expected until Phase 4.
        note: target.name === 'saga-orchestrator' ? 'not built yet - arrives in Phase 4' : undefined,
      };
    }
    return {
      service: target.name,
      url: target.url,
      reachable: true,
      healthy: result.value.status === 200,
      database: (result.value.body as { database?: unknown }).database,
    };
  });

  const requiredUp = services.filter((s) => s.service !== 'saga-orchestrator').every((s) => s.reachable && s.healthy);

  res.status(requiredUp ? 200 : 503).json({
    system: requiredUp ? 'ok' : 'degraded',
    phase: 1,
    services,
  });
});

/** GET / -- a map of the lab, so you never have to grep for a port. */
service.app.get(['/', '/system/routes'], (_req, res) => {
  res.json({
    name: 'saga-ecommerce API gateway',
    phase: '5 - saga orchestration with compensation',
    controlPanel: 'http://localhost:3007/  (a separate app — this gateway serves no UI)',
    routes: ROUTES.map((r) => `${r.prefix}/* -> ${r.target} (${r.baseUrl})`),
    tryThis: [
      'GET  /system/health',
      'GET  /products',
      'POST /orders  {"customerId":"cust-1","items":[{"sku":"SKU-KEYBOARD","quantity":1}]}',
      'GET  /orders/:id',
      'GET  /orders/_meta/state-machine',
    ],
    note: 'An order created now stays PENDING forever. Nothing coordinates it yet. That is Phase 2.',
  });
});

await service.start();
