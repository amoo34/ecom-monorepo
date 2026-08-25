import type { Logger } from '@saga/observability';
import { encodeSimulation, envString, serviceRequest, type FailureSimulation } from '@saga/shared';

const ORDER = envString('ORDER_SERVICE_URL', 'http://localhost:3001');
const INVENTORY = envString('INVENTORY_SERVICE_URL', 'http://localhost:3002');
const PAYMENT = envString('PAYMENT_SERVICE_URL', 'http://localhost:3003');
const SHIPPING = envString('SHIPPING_SERVICE_URL', 'http://localhost:3004');
const NOTIFICATION = envString('NOTIFICATION_SERVICE_URL', 'http://localhost:3005');

export interface SagaPayload {
  orderId: string;
  customerId: string;
  amountCents: number;
  items: Array<{ sku: string; quantity: number }>;
  simulate: FailureSimulation;
}

export interface StepContext {
  sagaId: string;
  payload: SagaPayload;
  logger: Logger;
}

export interface SagaStep {
  name: string;
  /** The order status to move to before running this step, if any. */
  orderStatusBefore?: string;
  /** The order status to move to after this step succeeds, if any. */
  orderStatusAfter?: string;
  /** Do the work. Throwing triggers compensation of every earlier step. */
  execute(ctx: StepContext): Promise<unknown>;
  /**
   * Undo the work. Only called if `execute` SUCCEEDED.
   *
   * Must be idempotent, and must treat "there was nothing to undo" as success.
   * Compensation runs when things are already going wrong, gets retried more
   * than anything else, and is the last line of defence -- if it throws
   * spuriously, the saga lands in FAILED and a human gets paged.
   *
   * `undefined` means this step has nothing to undo.
   */
  compensate?(ctx: StepContext): Promise<unknown>;
}

/**
 * ###########################################################################
 *   THE SAGA DEFINITION
 * ###########################################################################
 *
 * The entire pattern, in one data structure: an ordered list of steps, each
 * paired with the action that undoes it.
 *
 * Forward:      step[0] → step[1] → step[2] → step[3] → step[4]
 * On failure
 * at step[3]:   compensate[2] → compensate[1] → compensate[0]
 *
 * Two rules that are easy to state and easy to get wrong:
 *
 *  1. COMPENSATION RUNS IN REVERSE. Not because it looks tidy, but because
 *     later steps may depend on earlier ones. Releasing inventory before
 *     refunding the payment could let another order grab the stock while we
 *     still hold the customer's money -- briefly promising goods we have been
 *     paid for and no longer have.
 *
 *  2. ONLY COMPENSATE WHAT SUCCEEDED. The step that failed did not commit
 *     anything, so undoing it is at best a no-op and at worst destructive.
 *     `current_step` in the database is what tells us where to start.
 *
 * And the rule that is neither easy nor tidy: EVERY compensating action here
 * had to be designed by a human who understood the business. There is no
 * generic inverse of "charge a card". `refund` is a business decision about
 * what fairness means, encoded as an HTTP call.
 */
export const CREATE_ORDER_SAGA: SagaStep[] = [
  // -------------------------------------------------------------------------
  {
    name: 'CREATE_ORDER',
    // Already done -- order-service created the order in its own transaction
    // and then started this saga. Recorded as a step so the history is complete.
    async execute() {
      return { alreadyDone: true, note: 'order created by order-service before the saga started' };
    },
    // No `compensate` here on purpose.
    //
    // Cancelling the order is not this STEP's compensation -- it is the SAGA's
    // conclusion, and only the executor knows what that conclusion is. If a
    // step compensated the order to CANCELLED, it would do so before the
    // executor had finished unwinding, and a later compensation failure could
    // no longer be reflected: CANCELLED is terminal.
    //
    // That produced a genuinely dangerous bug the first time this ran -- an
    // order reading CANCELLED (implying "cleanly undone, nothing owed") while
    // the customer was still charged $399 because the refund had failed. The
    // order state must never claim more than the saga achieved.
  },

  // -------------------------------------------------------------------------
  {
    name: 'RESERVE_INVENTORY',
    orderStatusAfter: 'INVENTORY_RESERVED',
    async execute(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${INVENTORY}/reservations`,
        body: { orderId: ctx.payload.orderId, items: ctx.payload.items, sagaId: ctx.sagaId },
        headers: encodeSimulation(ctx.payload.simulate),
        target: 'inventory-service',
        timeoutMs: 3_000,
        logger: ctx.logger,
      });
    },
    async compensate(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${INVENTORY}/reservations/release`,
        body: { orderId: ctx.payload.orderId, reason: `saga ${ctx.sagaId} compensating` },
        target: 'inventory-service',
        timeoutMs: 3_000,
        logger: ctx.logger,
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'PAYMENT',
    orderStatusBefore: 'PAYMENT_PROCESSING',
    orderStatusAfter: 'PAID',
    async execute(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${PAYMENT}/payments`,
        body: {
          orderId: ctx.payload.orderId,
          customerId: ctx.payload.customerId,
          amountCents: ctx.payload.amountCents,
          sagaId: ctx.sagaId,
        },
        headers: encodeSimulation(ctx.payload.simulate),
        target: 'payment-service',
        timeoutMs: 2_000,
        logger: ctx.logger,
      });
    },
    /**
     * The most consequential compensating action in the system, and the one
     * most likely to fail on its own. When it does, the saga cannot reach
     * COMPENSATED -- the customer is still out of pocket. It goes to FAILED
     * and someone has to deal with it by hand. That is Scenario 10, and the
     * fact that it exists is the honest answer to "is a saga as good as a
     * transaction?". No. It is not.
     */
    async compensate(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${PAYMENT}/payments/refund`,
        body: { orderId: ctx.payload.orderId, reason: `saga ${ctx.sagaId} compensating` },
        headers: encodeSimulation(ctx.payload.simulate),
        target: 'payment-service',
        timeoutMs: 5_000,
        logger: ctx.logger,
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'CREATE_SHIPMENT',
    orderStatusBefore: 'SHIPPING',
    async execute(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${SHIPPING}/shipments`,
        body: { orderId: ctx.payload.orderId, customerId: ctx.payload.customerId, sagaId: ctx.sagaId },
        headers: encodeSimulation(ctx.payload.simulate),
        target: 'shipping-service',
        timeoutMs: 3_000,
        logger: ctx.logger,
      });
    },
    async compensate(ctx) {
      return serviceRequest({
        method: 'POST',
        url: `${SHIPPING}/shipments/cancel`,
        body: { orderId: ctx.payload.orderId, reason: `saga ${ctx.sagaId} compensating` },
        target: 'shipping-service',
        timeoutMs: 3_000,
        logger: ctx.logger,
      });
    },
  },

  // -------------------------------------------------------------------------
  {
    name: 'COMPLETE_ORDER',
    orderStatusAfter: 'COMPLETED',
    async execute(ctx) {
      // Confirm the reservation: the hold becomes a real reduction in stock,
      // because the goods are genuinely leaving. After this, releasing is no
      // longer possible -- which is exactly why it is the LAST forward step.
      await serviceRequest({
        method: 'POST',
        url: `${INVENTORY}/reservations/confirm`,
        body: { orderId: ctx.payload.orderId },
        target: 'inventory-service',
        timeoutMs: 3_000,
        logger: ctx.logger,
      });

      // Best-effort. A failed email must not fail an order that has shipped,
      // so this one swallows its error on purpose.
      await notifySafely(ctx, 'ORDER_CONFIRMATION');
      return { completed: true };
    },
    // No compensation. By definition nothing runs after the final step, so
    // there is nothing that could ever ask us to undo it. And COMPLETED is
    // terminal in the order state machine: undoing a completed order is a
    // return, a different business process with its own saga.
  },
];

// --------------------------------------------------------------------------

export async function transitionOrder(ctx: StepContext, to: string, reason: string): Promise<unknown> {
  return serviceRequest({
    method: 'POST',
    url: `${ORDER}/orders/${ctx.payload.orderId}/transition`,
    body: { to, reason, actor: 'saga-orchestrator', sagaId: ctx.sagaId },
    target: 'order-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

export async function notifySafely(ctx: StepContext, kind: string): Promise<void> {
  try {
    await serviceRequest({
      method: 'POST',
      url: `${NOTIFICATION}/notifications`,
      body: { orderId: ctx.payload.orderId, kind, sagaId: ctx.sagaId },
      headers: encodeSimulation(ctx.payload.simulate),
      target: 'notification-service',
      timeoutMs: 3_000,
      logger: ctx.logger,
    });
  } catch (err) {
    ctx.logger.warn({ err, kind, orderId: ctx.payload.orderId }, `notification ${kind} failed - continuing`);
  }
}
