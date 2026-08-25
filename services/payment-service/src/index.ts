import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@saga/observability';
import { createPool, createService, envInt, installCrashHandlers, requireEnv } from '@saga/shared';
import { paymentsRouter } from './routes/payments.js';

const SERVICE_NAME = 'payment-service';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

const pool = createPool({ url: requireEnv('DATABASE_URL'), service: SERVICE_NAME, logger });

const service = createService({
  name: SERVICE_NAME,
  port: envInt('PORT', 3003),
  pool,
  databaseName: requireEnv('DATABASE_NAME'),
  migrationsDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations'),
  logger,
});

service.app.use(paymentsRouter(pool, logger));

await service.start();
