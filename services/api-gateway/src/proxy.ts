import type { Request, Response } from 'express';
import { outboundTraceHeaders, type Logger } from '@saga/observability';

/**
 * A hand-written proxy, ~50 lines, instead of http-proxy-middleware.
 *
 * A proxy library would do this better in production. It would also hide the
 * two things worth looking at here: which headers get forwarded, and what
 * happens when the upstream does not answer.
 *
 * The gateway is the EDGE. It is where a correlationId is minted for a
 * business transaction that is about to touch five services. Everything
 * downstream inherits it; nothing downstream may replace it.
 */
export function forwardTo(opts: { target: string; baseUrl: string; timeoutMs?: number; logger: Logger }) {
  return async function forward(req: Request, res: Response): Promise<void> {
    const url = `${opts.baseUrl}${req.originalUrl}`;
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const upstream = await fetch(url, {
        method: req.method,
        headers: {
          'content-type': 'application/json',
          // Trace context in, trace context out. This one line is the
          // difference between logs you can follow and logs you cannot.
          ...outboundTraceHeaders(),
          // Idempotency keys are a client concern and must survive the hop
          // untouched -- the gateway must never invent or rewrite one.
          ...(req.headers['idempotency-key']
            ? { 'idempotency-key': String(req.headers['idempotency-key']) }
            : {}),
        },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body ?? {}),
        signal: controller.signal,
      });

      const text = await upstream.text();
      // Status and body pass through untouched. A gateway that reinterprets
      // downstream errors is a gateway that lies to its clients.
      res.status(upstream.status);
      res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json');
      res.send(text);
    } catch (err) {
      const elapsedMs = Date.now() - startedAt;

      if (controller.signal.aborted) {
        opts.logger.warn({ target: opts.target, url, timeoutMs }, `upstream timeout: ${opts.target}`);
        res.status(504).json({
          error: {
            code: 'UPSTREAM_TIMEOUT',
            message:
              `${opts.target} did not respond within ${timeoutMs}ms. ` +
              `IMPORTANT: this does not mean the request failed. It may have been processed.`,
            failureClass: 'UNKNOWN',
            target: opts.target,
          },
        });
        return;
      }

      opts.logger.warn({ target: opts.target, url, err, elapsedMs }, `upstream unreachable: ${opts.target}`);
      res.status(503).json({
        error: {
          code: 'UPSTREAM_UNAVAILABLE',
          message: `Cannot reach ${opts.target}. Is it running? (npm run dev)`,
          failureClass: 'TRANSIENT',
          target: opts.target,
        },
      });
    } finally {
      clearTimeout(timer);
    }
  };
}
