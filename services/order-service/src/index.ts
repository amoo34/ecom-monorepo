import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@saga/observability';
import { createPool, createService, envInt, installCrashHandlers, requireEnv } from '@saga/shared';
import { ordersRouter } from './routes/orders.js';

const SERVICE_NAME = 'order-service';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

// This pool reaches exactly one database: order_db on port 5433. There is no
// second pool in this process, and no configuration that would give it one.
const pool = createPool({ url: requireEnv('DATABASE_URL'), service: SERVICE_NAME, logger });

const service = createService({
  name: SERVICE_NAME,
  port: envInt('PORT', 3001),
  pool,
  databaseName: requireEnv('DATABASE_NAME'),
  migrationsDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations'),
  logger,
});

service.app.use(ordersRouter(pool, logger));

await service.start();
