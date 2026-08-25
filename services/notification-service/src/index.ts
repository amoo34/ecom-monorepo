import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@saga/observability';
import { createPool, createService, envInt, installCrashHandlers, requireEnv } from '@saga/shared';
import { notificationsRouter } from './routes/notifications.js';

const SERVICE_NAME = 'notification-service';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

const pool = createPool({ url: requireEnv('DATABASE_URL'), service: SERVICE_NAME, logger });

const service = createService({
  name: SERVICE_NAME,
  port: envInt('PORT', 3005),
  pool,
  databaseName: requireEnv('DATABASE_NAME'),
  migrationsDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations'),
  logger,
});

service.app.use(notificationsRouter(pool, logger));

await service.start();
