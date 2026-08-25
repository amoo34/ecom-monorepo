import type { Logger } from '@saga/observability';
import { failureClassOf, withTransaction, type Db, type FailureSimulation } from '@saga/shared';
import {
  chargePayment,
  confirmInventory,
  createShipment,
  notify,
  reserveInventory,
} from '../clients/participants.js';
import { transitionStatus, type Order } from '../repository/order-repository.js';

/**
 * ###########################################################################
 *
 *   PHASE 2 — THE NAIVE DISTRIBUTED TRANSACTION
 *
 *   This code is WRONG. It is here to be wrong, carefully and completely.
 *
 * ###########################################################################
 *
 * It is also exactly what almost everyone writes the first time. There is
 * nothing stupid about it -- read it and it looks fine. It reads like a
 * transaction: do this, then this, then this. The steps are in the right
 * order. The error handling looks present. The happy path works perfectly, and
 * it will keep working perfectly in development, in CI, and in the demo.
 *
 * What it is missing is any answer to one question:
 *
 *          WHAT UNDOES THE STEPS THAT ALREADY SUCCEEDED?
 *
 * Nothing. Nothing undoes them. There is no `try/catch` here that releases the
 * inventory, no `finally` that refunds the card. And crucially -- this is the
 * part worth sitting with -- YOU CANNOT ADD ONE WITH A DATABASE FEATURE.
 * There is no BEGIN to wrap around this function. The four COMMITs below
 * happen in four different database servers, and by the time step 4 fails,
 * steps 1 to 3 are durable, visible, and irreversible.
 *
 * Read the sequence of local transactions this produces:
 *
 *   order_db      BEGIN … INSERT orders (PENDING) … COMMIT     ← done
 *   inventory_db  BEGIN … UPDATE inventory … COMMIT            ← done
 *   payment_db    BEGIN … INSERT payment (CAPTURED) … COMMIT   ← MONEY MOVED
 *   shipping_db   ✘ fails
 *
 * Four separate transactions. Four separate write-ahead logs. No coordinator.
 * Phase 3 runs exactly this and shows you the wreckage.
 *
 * ---------------------------------------------------------------------------
 * A second, quieter flaw worth noticing while you are here
 * ---------------------------------------------------------------------------
 * This function is SYNCHRONOUS: the client's HTTP request is held open for the
 * entire chain. The customer waits for the warehouse, the bank and the courier
 * before their browser gets a response, and their availability is now the
 * product of four services' availability.
 *
 * The saga in Phase 4 returns immediately and finishes the work in the
 * background. That is not an incidental difference -- it is most of why saga
 * systems feel different to operate.
 */
export async function runNaiveFlow(args: {
  pool: Db;
  order: Order;
  simulate: FailureSimulation;
  logger: Logger;
}): Promise<{ finalStatus: string }> {
  const { pool, order, simulate, logger } = args;
  const ctx = { simulate, logger };

  logger.info({ orderId: order.id }, '=== NAIVE FLOW START (no compensation exists) ===');

  // ---- STEP 1: reserve inventory ----------------------------------------
  await reserveInventory(
    { orderId: order.id, items: order.items.map((i) => ({ sku: i.sku, quantity: i.quantity })) },
    ctx,
  );
  await move(pool, order.id, 'INVENTORY_RESERVED', 'inventory reserved', logger);
  // ⚠️ inventory_db has now COMMITTED. Stock is held. If anything below fails,
  //    that stock stays held forever. Nothing in this file releases it.

  // ---- STEP 2: charge the customer --------------------------------------
  await move(pool, order.id, 'PAYMENT_PROCESSING', 'charging customer', logger);
  const payment = await chargePayment(
    { orderId: order.id, customerId: order.customerId, amountCents: order.totalCents },
    ctx,
  );
  await move(pool, order.id, 'PAID', `captured ${payment.payment.providerReference}`, logger);
  // ⚠️ REAL MONEY HAS MOVED, in a system we do not own. There is no rollback
  //    for this. Only a refund -- which this file does not perform.

  // ---- STEP 3: ship it ---------------------------------------------------
  await move(pool, order.id, 'SHIPPING', 'creating shipment', logger);
  const shipment = await createShipment({ orderId: order.id, customerId: order.customerId }, ctx);
  // ⚠️ If the line above throws, this function exits here. Steps 1 and 2 have
  //    already committed and NOTHING will undo them. The order is stranded at
  //    SHIPPING, the stock stays reserved, and the customer stays charged.

  // ---- STEP 4: finish ----------------------------------------------------
  await confirmInventory({ orderId: order.id }, ctx);
  await move(pool, order.id, 'COMPLETED', `shipped ${shipment.shipment.trackingNumber}`, logger);

  // Notification last, once the outcome is certain. An email is the one action
  // in this system that cannot be taken back.
  await notify({ orderId: order.id, kind: 'ORDER_CONFIRMATION' }, ctx).catch((err) => {
    // Swallowed on purpose: failing to email is not a reason to fail an order
    // that has already shipped. Which of your steps are "critical" and which
    // are "best effort" is a business decision, and it belongs in the code,
    // explicitly, like this.
    logger.warn({ err, orderId: order.id }, 'confirmation email failed - order still completed');
  });

  logger.info({ orderId: order.id }, '=== NAIVE FLOW COMPLETE ===');
  return { finalStatus: 'COMPLETED' };
}

/**
 * What the naive flow does on failure: gives up, and writes down where it got
 * to. That is all. No compensation is attempted, because none exists.
 *
 * Note the honesty of leaving the order in FAILED rather than CANCELLED.
 * CANCELLED would claim the order was cleanly undone. It was not. FAILED means
 * "this stopped part-way through and somebody needs to look at it", which is
 * the truth.
 */
export async function recordNaiveFailure(args: {
  pool: Db;
  orderId: string;
  currentStatus: string;
  err: unknown;
  logger: Logger;
}): Promise<void> {
  const { pool, orderId, err, logger } = args;
  const message = err instanceof Error ? err.message : String(err);
  const failureClass = failureClassOf(err);

  logger.error(
    { orderId, failureClass, err },
    `NAIVE FLOW FAILED at status ${args.currentStatus} -- and nothing will clean up after it`,
  );

  try {
    await withTransaction(
      pool,
      async (tx) => {
        // Only PENDING has a legal path straight to FAILED. From further along
        // the flow the state machine refuses, because those states imply
        // committed work elsewhere that a bare "FAILED" would paper over.
        // The refusal is correct, and in Phase 5 the answer becomes CANCELLING.
        await transitionStatus(tx, {
          orderId,
          to: 'FAILED',
          reason: `naive flow failed: ${message}`,
          actor: 'order-service',
          failureReason: message,
        });
      },
      { label: 'naive-failure', logger },
    );
  } catch (transitionErr) {
    logger.error(
      { orderId, err: transitionErr },
      `could not even mark the order FAILED -- it is stranded at ${args.currentStatus}. ` +
        `This is what "no compensation" actually looks like.`,
    );
  }
}

async function move(pool: Db, orderId: string, to: string, reason: string, logger: Logger): Promise<void> {
  await withTransaction(
    pool,
    async (tx) => {
      await transitionStatus(tx, { orderId, to: to as never, reason, actor: 'order-service' });
    },
    { label: `naive-move-${to}`, logger },
  );
}
