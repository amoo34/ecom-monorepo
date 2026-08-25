import type { Logger } from 'pino';
import { enrichContext, getContext, newTraceId, runWithContext, type TraceContext } from './context.js';

/**
 * The wire format for trace context over HTTP. From Phase 6 the same logical
 * fields travel as AMQP message headers instead.
 */
export const TRACE_HEADERS = {
  requestId: 'x-request-id',
  correlationId: 'x-correlation-id',
  causationId: 'x-causation-id',
  sagaId: 'x-saga-id',
} as const;

// Typed structurally so this package stays framework-free.
interface ReqLike {
  method: string;
  url: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
}
interface ResLike {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  on(event: 'finish', listener: () => void): unknown;
}

function header(req: ReqLike, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Establishes trace context for the lifetime of one inbound HTTP request.
 *
 * Note the asymmetry, which is deliberate:
 *   - requestId is ALWAYS new. This hop is this hop.
 *   - correlationId is inherited if present, minted only if we are the edge.
 *
 * If a downstream service ever mints a fresh correlationId, the saga's log
 * trail is severed at that point and you will not notice until you are on
 * call at 3am trying to work out why a customer was charged twice.
 */
export function traceMiddleware(service: string, logger: Logger) {
  return function traceMiddlewareHandler(req: ReqLike, res: ResLike, next: () => void): void {
    const inboundCorrelationId = header(req, TRACE_HEADERS.correlationId);

    const ctx: TraceContext = {
      service,
      requestId: newTraceId(),
      correlationId: inboundCorrelationId ?? newTraceId(),
      causationId: header(req, TRACE_HEADERS.requestId),
      sagaId: header(req, TRACE_HEADERS.sagaId),
    };

    runWithContext(ctx, () => {
      res.setHeader(TRACE_HEADERS.requestId, ctx.requestId!);
      res.setHeader(TRACE_HEADERS.correlationId, ctx.correlationId!);

      const path = req.originalUrl ?? req.url;
      const startedAt = process.hrtime.bigint();

      // Health checks poll constantly; logging them buries the interesting lines.
      const noisy = path.startsWith('/health');
      if (!noisy) logger.info({ httpMethod: req.method, path }, `--> ${req.method} ${path}`);

      res.on('finish', () => {
        if (noisy) return;
        const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
        logger.info(
          { httpMethod: req.method, path, status: res.statusCode, durationMs: Math.round(ms * 100) / 100 },
          `<-- ${req.method} ${path} ${res.statusCode} ${ms.toFixed(1)}ms`,
        );
      });

      next();
    });
  };
}

/**
 * Headers to attach when THIS service calls another one. correlationId is
 * forwarded unchanged; our requestId becomes the child's causationId.
 */
export function outboundTraceHeaders(extra?: Record<string, string | undefined>): Record<string, string> {
  const ctx = getContext();
  const headers: Record<string, string> = {};
  if (ctx?.correlationId) headers[TRACE_HEADERS.correlationId] = ctx.correlationId;
  if (ctx?.requestId) headers[TRACE_HEADERS.causationId] = ctx.requestId;
  if (ctx?.sagaId) headers[TRACE_HEADERS.sagaId] = ctx.sagaId;
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value !== undefined) headers[key] = value;
  }
  return headers;
}

export { enrichContext };
