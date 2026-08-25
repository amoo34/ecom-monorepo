import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createLogger, enrichContext, getContext } from '@saga/observability';
import {
  createPool,
  createService,
  envInt,
  failureSimulationSchema,
  installCrashHandlers,
  newId,
  NotFoundError,
  parseOrThrow,
  requireEnv,
} from '@saga/shared';
import { CREATE_ORDER_SAGA } from './saga/definition.js';
import { runSaga } from './saga/executor.js';
import * as repo from './saga/repository.js';

const SERVICE_NAME = 'saga-orchestrator';

const logger = createLogger(SERVICE_NAME);
installCrashHandlers(logger);

const pool = createPool({ url: requireEnv('DATABASE_URL'), service: SERVICE_NAME, logger });

const service = createService({
  name: SERVICE_NAME,
  port: envInt('PORT', 3006),
  pool,
  databaseName: requireEnv('DATABASE_NAME'),
  migrationsDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations'),
  logger,
});

const startSagaSchema = z.object({
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  amountCents: z.number().int().positive(),
  items: z.array(z.object({ sku: z.string(), quantity: z.number().int().positive() })).min(1),
  simulate: failureSimulationSchema.default({}),
});

/**
 * POST /sagas -- start a saga.
 *
 * Persist first, respond second, execute third. The order matters:
 *
 * If we executed before persisting, a crash mid-saga would leave no record
 * that a saga ever existed -- and therefore no way to discover that a customer
 * was charged. The row goes in first so that the very worst case is a saga
 * stuck in STARTED, which is something a recovery sweep can find and re-drive.
 *
 * Then we respond 202 and run the saga DETACHED, because a saga is a
 * long-running process, not a request handler. The caller must not wait for
 * four services; if it did, we would have rebuilt the naive flow with extra
 * steps.
 */
service.app.post('/sagas', async (req, res) => {
  const input = parseOrThrow(startSagaSchema, req.body, 'start-saga request');
  const sagaId = newId('saga');
  const correlationId = getContext()?.correlationId ?? sagaId;
  enrichContext({ sagaId, orderId: input.orderId });

  const payload = {
    orderId: input.orderId,
    customerId: input.customerId,
    amountCents: input.amountCents,
    items: input.items,
    simulate: input.simulate,
  };

  await repo.createSaga(pool, { id: sagaId, payload, correlationId }, logger);

  res.status(202).json({
    saga: { id: sagaId, orderId: input.orderId, state: 'STARTED' },
    note: 'Saga accepted and running in the background. Poll GET /sagas/:id.',
  });

  // Detached. `void` is intentional -- nothing awaits this, and the promise
  // must not be allowed to reject into the request handler that has already
  // responded. The catch is the last line of defence: an unhandled rejection
  // here would kill the process and abandon the saga silently.
  void runSaga({ pool, sagaId, payload, correlationId, logger }).catch((err) => {
    logger.fatal({ sagaId, err }, `saga executor crashed for ${sagaId}`);
    void repo.updateSagaState(
      pool,
      sagaId,
      { state: 'FAILED', failureReason: `executor crashed: ${(err as Error).message}`, completed: true },
      logger,
    );
  });
});

/**
 * GET /sagas/:id -- the complete history of one saga.
 *
 * This endpoint is the answer to "what actually happened?", and it is the main
 * practical advantage of orchestration over choreography. One query, one
 * service, the whole story in order -- forward steps and compensations
 * interleaved, with timings and error messages.
 *
 * In choreography (Phase 11) this view does not exist anywhere, because no
 * single component knows the whole story. You will feel the difference.
 */
service.app.get('/sagas/:id', async (req, res) => {
  const id = req.params.id!;
  // Accept an order id too -- when debugging you almost always have the order
  // in front of you, not the saga.
  const saga = id.startsWith('ord_') ? await repo.findSagaByOrder(pool, id) : await repo.findSaga(pool, id);
  if (!saga) throw new NotFoundError('Saga', id);

  const steps = await repo.getSteps(pool, saga.id);

  res.json({
    sagaId: saga.id,
    orderId: saga.orderId,
    state: saga.state,
    currentStep: saga.currentStep,
    totalSteps: CREATE_ORDER_SAGA.length,
    amountCents: saga.amountCents,
    failureReason: saga.failureReason,
    correlationId: saga.correlationId,
    createdAt: saga.createdAt,
    completedAt: saga.completedAt,
    steps,
    compensated: steps.filter((s) => s.direction === 'COMPENSATION' && s.status === 'SUCCESS').length,
  });
});

service.app.get('/sagas', async (req, res) => {
  const limit = Math.min(Number.parseInt(String(req.query.limit ?? '25'), 10) || 25, 100);
  const sagas = await repo.listSagas(pool, limit);
  res.json({ sagas, count: sagas.length });
});

/** The saga definition itself, served over HTTP. Handy while experimenting. */
service.app.get('/sagas/_meta/definition', async (_req, res) => {
  res.json({
    sagaType: 'CREATE_ORDER',
    steps: CREATE_ORDER_SAGA.map((s, index) => ({
      index,
      name: s.name,
      orderStatusBefore: s.orderStatusBefore ?? null,
      orderStatusAfter: s.orderStatusAfter ?? null,
      compensation: s.compensate ? `COMPENSATE_${s.name}` : null,
    })),
    note: 'Compensation runs in reverse order, starting from the step BEFORE the one that failed.',
  });
});

await service.start();
