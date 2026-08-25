import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { createLogger, getContext, traceMiddleware, type Logger } from '@saga/observability';
import { assertOwnDatabase, type Db } from './db.js';
import { runMigrations } from './migrate.js';
import { AppError, failureClassOf } from './errors.js';

export interface ServiceOptions {
  /** Short name, e.g. "order-service". Appears on every log line. */
  name: string;
  port: number;
  /** The pool for THIS service's own database. */
  pool?: Db;
  /** Boot fails unless the pool is actually connected to this database. */
  databaseName?: string;
  /** Absolute path to this service's migrations. Applied at boot. */
  migrationsDir?: string;
  logger?: Logger;
}

export interface Service {
  app: Express;
  logger: Logger;
  /** Applies migrations, then listens. Call after registering your routes. */
  start(): Promise<Server>;
}

export function createService(opts: ServiceOptions): Service {
  const logger = opts.logger ?? createLogger(opts.name);
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));
  app.use(traceMiddleware(opts.name, logger));

  const bootedAt = Date.now();

  app.get('/health', async (_req: Request, res: Response) => {
    let database: { reachable: boolean; name?: string; error?: string } = { reachable: false };
    if (opts.pool) {
      try {
        const { rows } = await opts.pool.query<{ db: string }>('SELECT current_database() AS db');
        database = { reachable: true, name: rows[0]!.db };
      } catch (err) {
        database = { reachable: false, error: (err as Error).message };
      }
    }

    // A service whose own database is unreachable is NOT healthy. Reporting 200
    // here would make the whole lab lie to you at exactly the wrong moment.
    const healthy = opts.pool ? database.reachable : true;
    res.status(healthy ? 200 : 503).json({
      service: opts.name,
      status: healthy ? 'ok' : 'degraded',
      uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
      database,
    });
  });

  async function start(): Promise<Server> {
    if (opts.pool && opts.databaseName) {
      await assertOwnDatabase(opts.pool, opts.databaseName, logger);
    }
    if (opts.pool && opts.migrationsDir) {
      await runMigrations({ pool: opts.pool, dir: opts.migrationsDir, logger });
    }

    // Registered last so they sit behind every route the caller added.
    app.use(notFoundHandler);
    app.use(errorHandler(logger));

    return new Promise((resolve) => {
      const server = app.listen(opts.port, () => {
        logger.info({ port: opts.port }, `${opts.name} listening on http://localhost:${opts.port}`);
        resolve(server);
      });

      const shutdown = (signal: string) => {
        logger.info({ signal }, 'shutting down');
        server.close(() => {
          void opts.pool?.end().then(() => process.exit(0));
          if (!opts.pool) process.exit(0);
        });
        // Do not hang forever on a stuck connection.
        setTimeout(() => process.exit(1), 5_000).unref();
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    });
  }

  return { app, logger, start };
}

function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${req.method} ${req.originalUrl}` },
  });
}

/**
 * Every error response carries the trace ids and the failure class. When you
 * are staring at a broken saga, the response body should already tell you
 * which log lines to go read and whether a retry could ever help.
 */
function errorHandler(logger: Logger) {
  return function handle(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
    const ctx = getContext();
    const failureClass = failureClassOf(err);

    if (err instanceof AppError) {
      logger.warn({ err, code: err.code, failureClass }, `request failed: ${err.message}`);
      res.status(err.status).json({
        error: {
          code: err.code,
          message: err.message,
          failureClass,
          details: err.details ?? undefined,
          requestId: ctx?.requestId,
          correlationId: ctx?.correlationId,
        },
      });
      return;
    }

    // Malformed JSON body from express.json().
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({
        error: { code: 'MALFORMED_JSON', message: err.message, failureClass: 'PERMANENT', requestId: ctx?.requestId },
      });
      return;
    }

    logger.error({ err }, `unhandled error: ${(err as Error)?.message ?? String(err)}`);
    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: (err as Error)?.message ?? 'unknown error',
        failureClass,
        requestId: ctx?.requestId,
        correlationId: ctx?.correlationId,
      },
    });
  };
}

/** Crash loudly on programmer error rather than limping along in an unknown state. */
export function installCrashHandlers(logger: Logger): void {
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'unhandled promise rejection - exiting');
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception - exiting');
    process.exit(1);
  });
}
