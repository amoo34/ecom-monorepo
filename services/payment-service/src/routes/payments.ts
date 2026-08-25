import { Router } from 'express';
import { z } from 'zod';
import { enrichContext, getContext, type Logger } from '@saga/observability';
import {
  ConflictError,
  decodeSimulation,
  newId,
  NotFoundError,
  parseOrThrow,
  SIMULATE_HEADER,
  withTransaction,
  type Db,
} from '@saga/shared';
import { charge, refund } from '../provider/fake-provider.js';

const chargeSchema = z.object({
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  amountCents: z.number().int().positive(),
  currency: z.string().default('USD'),
  sagaId: z.string().optional(),
});

const refundSchema = z.object({
  orderId: z.string().min(1),
  reason: z.string().default('saga compensation'),
});

interface PaymentRow {
  id: string;
  order_id: string;
  customer_id: string;
  amount_cents: number;
  currency: string;
  status: string;
  provider_reference: string | null;
  failure_reason: string | null;
  correlation_id: string | null;
  saga_id: string | null;
  created_at: Date;
  updated_at: Date;
}

interface RefundRow {
  id: string;
  payment_id: string;
  order_id: string;
  amount_cents: number;
  status: string;
  reason: string;
  attempt_count: number;
  last_error: string | null;
  created_at: Date;
}

export function paymentsRouter(pool: Db, logger: Logger): Router {
  const router = Router();

  /**
   * POST /payments -- charge the customer.
   *
   * The order of operations here is the whole lesson, so read it slowly:
   *
   *   1. INSERT the payment row as PENDING and COMMIT.
   *   2. Call the provider. Money moves in a system we do not own.
   *   3. UPDATE the payment row with the outcome and COMMIT.
   *
   * Three separate steps, because they CANNOT be one. The provider call is not
   * transactional -- there is no way to include "money moved at Stripe" inside
   * a Postgres transaction, and no way to roll it back if step 3 fails.
   *
   * Which means this function has its own miniature version of the entire
   * distributed-transaction problem inside it. If the process dies between
   * step 2 and step 3, the customer is charged and our database says PENDING
   * forever. The PENDING row is the only evidence that a charge was even
   * attempted, which is exactly why it must be written BEFORE the call and not
   * after. Writing it after would leave a charge with no trace at all.
   *
   * Phase 8 turns that PENDING row into a recoverable state by adding an
   * idempotency key and a provider lookup. For now it is simply a hazard we
   * have written down.
   */
  router.post('/payments', async (req, res) => {
    const input = parseOrThrow(chargeSchema, req.body, 'charge request');
    const sim = decodeSimulation(req.headers[SIMULATE_HEADER]);
    enrichContext({ orderId: input.orderId, sagaId: input.sagaId });

    const paymentId = newId('pay');
    const ctx = getContext();

    // ---- step 1: record the intent, BEFORE money can possibly move --------
    await withTransaction(
      pool,
      async (tx) => {
        await tx.query(
          `INSERT INTO payments
             (id, order_id, customer_id, amount_cents, currency, status, correlation_id, saga_id)
           VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7)`,
          [
            paymentId,
            input.orderId,
            input.customerId,
            input.amountCents,
            input.currency,
            ctx?.correlationId ?? null,
            input.sagaId ?? null,
          ],
        );
      },
      { label: 'payment-intent', logger },
    );

    // ---- step 2: the non-transactional bit -------------------------------
    const outcome = await charge({
      paymentId,
      orderId: input.orderId,
      amountCents: input.amountCents,
      simulate: sim,
      logger,
    });

    // ---- step 3: record what happened ------------------------------------
    if (outcome.kind === 'DECLINED') {
      await withTransaction(
        pool,
        async (tx) => {
          await tx.query(
            `UPDATE payments SET status = 'FAILED', failure_reason = $2, updated_at = now() WHERE id = $1`,
            [paymentId, outcome.reason],
          );
        },
        { label: 'payment-declined', logger },
      );
      logger.warn({ paymentId, orderId: input.orderId, reason: outcome.reason }, 'payment declined');
      throw new ConflictError(`Payment declined: ${outcome.reason}`, {
        paymentId,
        orderId: input.orderId,
        reason: outcome.reason,
      });
    }

    await withTransaction(
      pool,
      async (tx) => {
        await tx.query(
          `UPDATE payments SET status = 'CAPTURED', provider_reference = $2, updated_at = now() WHERE id = $1`,
          [paymentId, outcome.providerReference],
        );
      },
      { label: 'payment-captured', logger },
    );

    logger.info(
      { paymentId, orderId: input.orderId, amountCents: input.amountCents, providerReference: outcome.providerReference },
      `CAPTURED ${input.amountCents} cents for ${input.orderId} -- real money has moved`,
    );

    res.status(201).json({
      payment: {
        id: paymentId,
        orderId: input.orderId,
        status: 'CAPTURED',
        amountCents: input.amountCents,
        providerReference: outcome.providerReference,
      },
    });
  });

  /**
   * POST /payments/refund -- THE COMPENSATING TRANSACTION for a capture.
   *
   * Idempotent: if a SUCCEEDED refund already exists for this order, return it
   * rather than issuing a second one. Compensation is retried more than
   * anything else in a saga, and a refund that runs twice gives money away.
   *
   * It can also fail (`simulate.refund = 'fail'`), and when it does the refund
   * row stays PENDING with an incremented attempt_count. That row is the
   * system's memory that it still owes the customer money -- Scenario 10.
   */
  router.post('/payments/refund', async (req, res) => {
    const input = parseOrThrow(refundSchema, req.body, 'refund request');
    const sim = decodeSimulation(req.headers[SIMULATE_HEADER]);
    enrichContext({ orderId: input.orderId });

    const { rows: paymentRows } = await pool.query<{
      id: string;
      amount_cents: number;
      status: string;
      provider_reference: string | null;
    }>(
      `SELECT id, amount_cents, status, provider_reference FROM payments
        WHERE order_id = $1 AND status = 'CAPTURED' ORDER BY created_at DESC LIMIT 1`,
      [input.orderId],
    );
    const payment = paymentRows[0];

    if (!payment) {
      // Nothing was ever captured, so there is nothing to compensate. This is
      // SUCCESS, not failure: the desired end state (customer not out of
      // pocket) already holds. A compensating action whose work is already
      // done must report success, or the saga will retry it forever.
      logger.info({ orderId: input.orderId }, 'refund requested but no captured payment - nothing to compensate');
      res.json({ orderId: input.orderId, refunded: false, reason: 'no captured payment', alreadySatisfied: true });
      return;
    }

    const { rows: existing } = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM refunds WHERE payment_id = $1 AND status = 'SUCCEEDED' LIMIT 1`,
      [payment.id],
    );
    if (existing[0]) {
      logger.info({ orderId: input.orderId, refundId: existing[0].id }, 'refund already issued - idempotent no-op');
      res.json({ orderId: input.orderId, refunded: true, refundId: existing[0].id, idempotentReplay: true });
      return;
    }

    const refundId = newId('ref');
    const ctx = getContext();

    await withTransaction(
      pool,
      async (tx) => {
        await tx.query(
          `INSERT INTO refunds (id, payment_id, order_id, amount_cents, status, reason, attempt_count, correlation_id)
           VALUES ($1, $2, $3, $4, 'PENDING', $5, 1, $6)`,
          [refundId, payment.id, input.orderId, payment.amount_cents, input.reason, ctx?.correlationId ?? null],
        );
      },
      { label: 'refund-intent', logger },
    );

    const result = await refund({
      providerReference: payment.provider_reference ?? payment.id,
      amountCents: payment.amount_cents,
      simulate: sim,
      logger,
    });

    if (result.kind === 'REFUND_FAILED') {
      await withTransaction(
        pool,
        async (tx) => {
          await tx.query(
            `UPDATE refunds
                SET status = 'FAILED', last_error = $2, next_attempt_at = now() + interval '30 seconds',
                    updated_at = now()
              WHERE id = $1`,
            [refundId, result.reason ?? 'unknown'],
          );
        },
        { label: 'refund-failed', logger },
      );

      logger.error(
        { orderId: input.orderId, refundId, amountCents: payment.amount_cents },
        'COMPENSATION FAILED: customer is still charged and we cannot undo it',
      );
      throw new ConflictError(`Refund failed: ${result.reason}`, {
        refundId,
        orderId: input.orderId,
        amountCents: payment.amount_cents,
        stillCharged: true,
      });
    }

    await withTransaction(
      pool,
      async (tx) => {
        await tx.query(`UPDATE refunds SET status = 'SUCCEEDED', updated_at = now() WHERE id = $1`, [refundId]);
        // The payment row is NOT deleted or reverted. It stays CAPTURED and a
        // refund row now sits beside it. Two facts, both permanently true --
        // exactly like a bank statement.
        await tx.query(`UPDATE payments SET status = 'REFUNDED', updated_at = now() WHERE id = $1`, [payment.id]);
      },
      { label: 'refund-succeeded', logger },
    );

    logger.info({ orderId: input.orderId, refundId, amountCents: payment.amount_cents }, 'refunded');
    res.json({ orderId: input.orderId, refunded: true, refundId, amountCents: payment.amount_cents });
  });

  router.get('/payments', async (req, res) => {
    const orderId = req.query.orderId ? String(req.query.orderId) : null;
    const { rows } = await pool.query<PaymentRow>(
      `SELECT * FROM payments
        WHERE ($1::text IS NULL OR order_id = $1)
        ORDER BY created_at DESC LIMIT 100`,
      [orderId],
    );
    res.json({ payments: rows.map(toPayment), count: rows.length });
  });

  router.get('/payments/:id', async (req, res) => {
    const { rows } = await pool.query<PaymentRow>(`SELECT * FROM payments WHERE id = $1`, [req.params.id!]);
    const payment = rows[0];
    if (!payment) throw new NotFoundError('Payment', req.params.id!);
    res.json({ payment: toPayment(payment) });
  });

  router.get('/refunds', async (req, res) => {
    const orderId = req.query.orderId ? String(req.query.orderId) : null;
    const { rows } = await pool.query<RefundRow>(
      `SELECT * FROM refunds
        WHERE ($1::text IS NULL OR order_id = $1)
        ORDER BY created_at DESC LIMIT 100`,
      [orderId],
    );
    res.json({
      refunds: rows.map((r) => ({
        id: r.id,
        paymentId: r.payment_id,
        orderId: r.order_id,
        amountCents: r.amount_cents,
        status: r.status,
        reason: r.reason,
        attemptCount: r.attempt_count,
        lastError: r.last_error,
        createdAt: r.created_at.toISOString(),
      })),
      count: rows.length,
    });
  });

  return router;
}

function toPayment(r: PaymentRow) {
  return {
    id: r.id,
    orderId: r.order_id,
    customerId: r.customer_id,
    amountCents: r.amount_cents,
    currency: r.currency,
    status: r.status,
    providerReference: r.provider_reference,
    failureReason: r.failure_reason,
    correlationId: r.correlation_id,
    sagaId: r.saga_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
