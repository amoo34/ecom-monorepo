import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@saga/observability';
import { createPool, createService, envInt, installCrashHandlers, requireEnv } from '@saga/shared';
import { catalogRouter } from './routes/catalog.js';
import { reservationsRouter } from './routes/reservations.js';

const SERVICE_NAME = 'inventory-service';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

const pool = createPool({ url: requireEnv('DATABASE_URL'), service: SERVICE_NAME, logger });

const service = createService({
  name: SERVICE_NAME,
  port: envInt('PORT', 3002),
  pool,
  databaseName: requireEnv('DATABASE_NAME'),
  migrationsDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations'),
  logger,
});

service.app.use(catalogRouter(pool, logger));
service.app.use(reservationsRouter(pool, logger));

await service.start();
