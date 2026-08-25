import type { Logger } from '@saga/observability';
import { withTransaction, type Db } from '@saga/shared';
import type { SagaPayload } from './definition.js';

export type SagaState = 'STARTED' | 'RUNNING' | 'COMPLETED' | 'COMPENSATING' | 'COMPENSATED' | 'FAILED';

export interface SagaInstance {
  id: string;
  sagaType: string;
  orderId: string;
  customerId: string;
  amountCents: number;
  state: SagaState;
  currentStep: number;
  payload: SagaPayload;
  failureReason: string | null;
  correlationId: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export async function createSaga(
  pool: Db,
  args: { id: string; payload: SagaPayload; correlationId: string },
  logger: Logger,
): Promise<void> {
  await withTransaction(
    pool,
    async (tx) => {
      await tx.query(
        `INSERT INTO saga_instances
           (id, saga_type, order_id, customer_id, amount_cents, state, payload, correlation_id)
         VALUES ($1, 'CREATE_ORDER', $2, $3, $4, 'STARTED', $5::jsonb, $6)`,
        [
          args.id,
          args.payload.orderId,
          args.payload.customerId,
          args.payload.amountCents,
          JSON.stringify(args.payload),
          args.correlationId,
        ],
      );
    },
    { label: 'create-saga', logger },
  );
}

export async function updateSagaState(
  pool: Db,
  sagaId: string,
  patch: { state?: SagaState; currentStep?: number; failureReason?: string; completed?: boolean },
  logger: Logger,
): Promise<void> {
  await withTransaction(
    pool,
    async (tx) => {
      await tx.query(
        `UPDATE saga_instances
            SET state          = COALESCE($2, state),
                current_step   = COALESCE($3, current_step),
                failure_reason = COALESCE($4, failure_reason),
                completed_at   = CASE WHEN $5::boolean THEN now() ELSE completed_at END,
                updated_at     = now()
          WHERE id = $1`,
        [sagaId, patch.state ?? null, patch.currentStep ?? null, patch.failureReason ?? null, patch.completed ?? false],
      );
    },
    { label: 'update-saga', logger },
  );
}

export async function startStep(
  pool: Db,
  args: {
    sagaId: string;
    stepName: string;
    stepIndex: number;
    direction: 'FORWARD' | 'COMPENSATION';
    request?: unknown;
  },
): Promise<string> {
  const { rows } = await pool.query<{ seq: string }>(
    `INSERT INTO saga_steps (saga_id, step_name, step_index, direction, status, request)
     VALUES ($1, $2, $3, $4, 'RUNNING', $5::jsonb)
     RETURNING seq`,
    [args.sagaId, args.stepName, args.stepIndex, args.direction, JSON.stringify(args.request ?? null)],
  );
  return rows[0]!.seq;
}

export async function finishStep(
  pool: Db,
  seq: string,
  result: { status: 'SUCCESS' | 'FAILED'; response?: unknown; error?: string; failureClass?: string },
): Promise<void> {
  await pool.query(
    `UPDATE saga_steps
        SET status        = $2,
            response      = $3::jsonb,
            error         = $4,
            failure_class = $5,
            finished_at   = now(),
            duration_ms   = EXTRACT(MILLISECONDS FROM (now() - started_at))::int
                          + EXTRACT(SECONDS FROM (now() - started_at))::int * 1000
      WHERE seq = $1`,
    [seq, result.status, JSON.stringify(result.response ?? null), result.error ?? null, result.failureClass ?? null],
  );
}

export async function recordSkippedCompensation(
  pool: Db,
  args: { sagaId: string; stepName: string; stepIndex: number },
): Promise<void> {
  await pool.query(
    `INSERT INTO saga_steps (saga_id, step_name, step_index, direction, status, finished_at, duration_ms)
     VALUES ($1, $2, $3, 'COMPENSATION', 'SKIPPED', now(), 0)`,
    [args.sagaId, `COMPENSATE_${args.stepName}`, args.stepIndex],
  );
}

export async function findSaga(pool: Db, sagaId: string): Promise<SagaInstance | null> {
  const { rows } = await pool.query(`SELECT * FROM saga_instances WHERE id = $1`, [sagaId]);
  return rows[0] ? toSaga(rows[0]) : null;
}

export async function findSagaByOrder(pool: Db, orderId: string): Promise<SagaInstance | null> {
  const { rows } = await pool.query(
    `SELECT * FROM saga_instances WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [orderId],
  );
  return rows[0] ? toSaga(rows[0]) : null;
}

export async function listSagas(pool: Db, limit: number): Promise<SagaInstance[]> {
  const { rows } = await pool.query(`SELECT * FROM saga_instances ORDER BY created_at DESC LIMIT $1`, [limit]);
  return rows.map(toSaga);
}

export interface SagaStepRow {
  step: string;
  stepIndex: number;
  direction: 'FORWARD' | 'COMPENSATION';
  status: string;
  attempt: number;
  error: string | null;
  failureClass: string | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
}

export async function getSteps(pool: Db, sagaId: string): Promise<SagaStepRow[]> {
  const { rows } = await pool.query(
    `SELECT step_name, step_index, direction, status, attempt, error, failure_class,
            duration_ms, started_at, finished_at
       FROM saga_steps WHERE saga_id = $1 ORDER BY seq ASC`,
    [sagaId],
  );
  return rows.map((r) => ({
    step: r.step_name,
    stepIndex: r.step_index,
    direction: r.direction,
    status: r.status,
    attempt: r.attempt,
    error: r.error,
    failureClass: r.failure_class,
    durationMs: r.duration_ms,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at ? r.finished_at.toISOString() : null,
  }));
}

function toSaga(r: Record<string, any>): SagaInstance {
  return {
    id: r.id,
    sagaType: r.saga_type,
    orderId: r.order_id,
    customerId: r.customer_id,
    amountCents: r.amount_cents,
    state: r.state,
    currentStep: r.current_step,
    payload: r.payload,
    failureReason: r.failure_reason,
    correlationId: r.correlation_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
  };
}
