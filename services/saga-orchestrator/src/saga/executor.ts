import { setTimeout as sleep } from 'node:timers/promises';
import { enrichContext, runWithContext, type Logger } from '@saga/observability';
import { envInt, failureClassOf, type Db } from '@saga/shared';
import { CREATE_ORDER_SAGA, notifySafely, transitionOrder, type SagaPayload, type StepContext } from './definition.js';
import * as repo from './repository.js';

const STEP_DELAY_MS = envInt('SAGA_STEP_DELAY_MS', 700);

/**
 * ###########################################################################
 *   THE SAGA EXECUTOR
 * ###########################################################################
 *
 * Runs forward until a step fails, then runs backward compensating everything
 * that succeeded.
 *
 * The single most important property of this loop is that IT PERSISTS BEFORE
 * AND AFTER EVERY STEP. Not for auditing -- for correctness. If this process
 * is killed at any line below, the database still knows which steps completed,
 * and therefore what is owed to the customer. An orchestrator that keeps saga
 * position in a local variable is one `kill -9` away from a permanently
 * stranded payment that nobody can even find.
 *
 * It also runs DETACHED from the HTTP request that started it. The client got
 * its 202 long ago. Nobody is waiting. If this crashes, no user sees an error
 * -- which is precisely why the saga row has to be the source of truth.
 */
export async function runSaga(args: {
  pool: Db;
  sagaId: string;
  payload: SagaPayload;
  correlationId: string;
  logger: Logger;
}): Promise<void> {
  const { pool, sagaId, payload, correlationId, logger } = args;

  // Re-establish trace context. The AsyncLocalStorage from the HTTP request is
  // gone -- this work is detached from it -- so correlationId has to be
  // restored from the persisted saga row. This is exactly why we stored it.
  await runWithContext(
    { service: 'saga-orchestrator', correlationId, sagaId, orderId: payload.orderId },
    async () => {
      const ctx: StepContext = { sagaId, payload, logger };

      await repo.updateSagaState(pool, sagaId, { state: 'RUNNING' }, logger);
      logger.info({ sagaId, orderId: payload.orderId }, `▶ saga ${sagaId} started`);

      // ---- FORWARD -------------------------------------------------------
      for (let index = 0; index < CREATE_ORDER_SAGA.length; index++) {
        const step = CREATE_ORDER_SAGA[index]!;
        if (STEP_DELAY_MS > 0) await sleep(STEP_DELAY_MS);

        // Persist the position BEFORE running. If we die mid-step, recovery
        // must assume the step MAY have taken effect -- an UNKNOWN outcome at
        // the saga level, and the reason every step needs to be idempotent.
        await repo.updateSagaState(pool, sagaId, { currentStep: index }, logger);

        const stepSeq = await repo.startStep(pool, {
          sagaId,
          stepName: step.name,
          stepIndex: index,
          direction: 'FORWARD',
          request: { orderId: payload.orderId },
        });

        try {
          if (step.orderStatusBefore) {
            await transitionOrder(ctx, step.orderStatusBefore, `saga step ${step.name} starting`);
          }

          const response = await step.execute(ctx);

          if (step.orderStatusAfter) {
            await transitionOrder(ctx, step.orderStatusAfter, `saga step ${step.name} succeeded`);
          }

          await repo.finishStep(pool, stepSeq, { status: 'SUCCESS', response });
          logger.info({ sagaId, step: step.name, index }, `  ✔ ${step.name}`);
        } catch (err) {
          const failureClass = failureClassOf(err);
          const message = err instanceof Error ? err.message : String(err);

          await repo.finishStep(pool, stepSeq, { status: 'FAILED', error: message, failureClass });
          logger.error(
            { sagaId, step: step.name, index, failureClass, err },
            `  ✘ ${step.name} FAILED (${failureClass}) — compensating`,
          );

          // The failed step did NOT commit, so we start compensating from the
          // step BEFORE it. Compensating the failed step could undo work that
          // never happened.
          await compensate(pool, { sagaId, ctx, fromIndex: index - 1, reason: message, logger });
          return;
        }
      }

      // ---- COMPLETED -----------------------------------------------------
      await repo.updateSagaState(
        pool,
        sagaId,
        { state: 'COMPLETED', currentStep: CREATE_ORDER_SAGA.length, completed: true },
        logger,
      );
      logger.info({ sagaId, orderId: payload.orderId }, `✅ saga ${sagaId} COMPLETED`);
    },
  );
}

/**
 * Walk backwards, undoing every step that succeeded.
 *
 * Note what this loop does NOT do: stop at the first failure. If refunding the
 * payment fails, we still try to release the inventory. Giving up entirely
 * would leave stock held for an order that is definitively dead, making a bad
 * situation worse. Compensate as much as you can, then report precisely what
 * could not be undone.
 *
 * That is a deliberate asymmetry with the forward path, and it is the right
 * one: forward, a failure means stop and undo. Backward, a failure means keep
 * going and escalate.
 */
async function compensate(
  pool: Db,
  args: { sagaId: string; ctx: StepContext; fromIndex: number; reason: string; logger: Logger },
): Promise<void> {
  const { sagaId, ctx, fromIndex, reason, logger } = args;

  await repo.updateSagaState(pool, sagaId, { state: 'COMPENSATING', failureReason: reason }, logger);

  // Tell order-service that undoing is now in progress. CANCELLING is a real,
  // observable state, not an implementation detail -- support staff looking at
  // this order need to know the difference between "cancelled" and "we are
  // currently trying to give the money back".
  try {
    await transitionOrder(ctx, 'CANCELLING', `compensating: ${reason}`);
  } catch (err) {
    // PENDING has no legal path to CANCELLING (nothing to compensate), so this
    // throws when the very first step failed. Not a problem -- the compensation
    // loop below has nothing to do either, and the final transition sorts it.
    logger.debug({ sagaId, err }, 'could not move order to CANCELLING (probably nothing was committed yet)');
  }

  logger.warn({ sagaId, fromIndex, reason }, `↩ compensating saga ${sagaId} from step ${fromIndex}`);

  const failures: Array<{ step: string; error: string }> = [];

  for (let index = fromIndex; index >= 0; index--) {
    const step = CREATE_ORDER_SAGA[index]!;
    if (!step.compensate) {
      await repo.recordSkippedCompensation(pool, { sagaId, stepName: step.name, stepIndex: index });
      continue;
    }

    if (STEP_DELAY_MS > 0) await sleep(STEP_DELAY_MS);

    const stepSeq = await repo.startStep(pool, {
      sagaId,
      stepName: `COMPENSATE_${step.name}`,
      stepIndex: index,
      direction: 'COMPENSATION',
      request: { orderId: ctx.payload.orderId },
    });

    try {
      const response = await step.compensate(ctx);
      await repo.finishStep(pool, stepSeq, { status: 'SUCCESS', response });
      logger.info({ sagaId, step: step.name }, `  ↩ compensated ${step.name}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failureClass = failureClassOf(err);
      await repo.finishStep(pool, stepSeq, { status: 'FAILED', error: message, failureClass });
      failures.push({ step: step.name, error: message });

      logger.error(
        { sagaId, step: step.name, failureClass, err },
        `  ✘✘ COMPENSATION FAILED for ${step.name} — continuing with the rest`,
      );
      // Deliberately no `return`. Keep unwinding.
    }
  }

  // ---- how did compensation end? ----------------------------------------
  //
  // The order's final state is decided HERE, once, with full knowledge of
  // whether every compensation succeeded. CANCELLED is a promise that nothing
  // is owed; we may only make it if that is true.
  if (failures.length > 0) {
    // The saga could not restore consistency. This is the honest, ugly,
    // important outcome: money or stock is in the wrong place and no automated
    // path remains. Phase 9 adds retry with backoff; even then, some of these
    // will need a human.
    const summary = failures.map((f) => `${f.step}: ${f.error}`).join(' | ');
    await repo.updateSagaState(
      pool,
      sagaId,
      { state: 'FAILED', failureReason: `compensation failed — ${summary}`, completed: true },
      logger,
    );
    await safeTransition(ctx, 'FAILED', `compensation failed: ${summary}`, logger);
    logger.fatal(
      { sagaId, orderId: ctx.payload.orderId, failures },
      `🚨 saga ${sagaId} FAILED: compensation did not complete. MANUAL INTERVENTION REQUIRED.`,
    );
    await notifySafely(ctx, 'ORDER_CANCELLED');
    return;
  }

  await safeTransition(ctx, 'CANCELLED', 'saga compensated: nothing is owed', logger);
  await repo.updateSagaState(pool, sagaId, { state: 'COMPENSATED', completed: true }, logger);
  logger.info({ sagaId, orderId: ctx.payload.orderId }, `↩ saga ${sagaId} COMPENSATED — system is consistent again`);
  await notifySafely(ctx, 'ORDER_CANCELLED');
}

async function safeTransition(ctx: StepContext, to: string, reason: string, logger: Logger): Promise<void> {
  try {
    await transitionOrder(ctx, to, reason);
  } catch (err) {
    logger.error({ err, to, orderId: ctx.payload.orderId }, `could not move order to ${to}`);
  }
}
