import { Router } from 'express';
import { z } from 'zod';
import { enrichContext, getContext, type Logger } from '@saga/observability';
import {
  envString,
  failureSimulationSchema,
  newId,
  NotFoundError,
  parseOrThrow,
  serviceRequest,
  withTransaction,
  type Db,
  type FailureSimulation,
} from '@saga/shared';
import { fetchPrices } from '../clients/catalog-client.js';
import { recordNaiveFailure, runNaiveFlow } from '../naive/naive-flow.js';
import { ORDER_STATUSES, type OrderStatus } from '../domain/order-state-machine.js';
import {
  findOrderById,
  getStatusHistory,
  insertOrder,
  listOrders,
  transitionStatus,
  type CoordinationMode,
  type OrderItem,
} from '../repository/order-repository.js';

const createOrderSchema = z.object({
  customerId: z.string().min(1),
  items: z
    .array(
      z.object({
        sku: z.string().min(1),
        quantity: z.number().int().positive().max(100),
      }),
    )
    .min(1)
    .max(20),
  // Which coordination strategy drives this order.
  //   NAIVE         Phase 2 — synchronous chain, no compensation
  //   ORCHESTRATED  Phase 4 — saga orchestrator, runs in the background
  //   CHOREOGRAPHED Phase 11
  coordinationMode: z.enum(['NAIVE', 'ORCHESTRATED', 'CHOREOGRAPHED']).default('NAIVE'),
  /** Deterministic failure injection for this order. Phase 10 makes it global. */
  simulate: failureSimulationSchema.default({}),
});

const SAGA_URL = envString('SAGA_ORCHESTRATOR_URL', 'http://localhost:3006');

export function ordersRouter(pool: Db, logger: Logger): Router {
  const router = Router();

  /**
   * POST /orders
   *
   * Creates the order in a local transaction, then hands it to whichever
   * coordinator the caller asked for. The three modes differ in ways that go
   * well beyond "does it compensate":
   *
   *   NAIVE         Runs the whole chain synchronously and holds the client's
   *                 request open until it finishes. Returns 201 on success,
   *                 500 on failure -- leaving a mess nobody cleans up.
   *
   *   ORCHESTRATED  Returns 201 PENDING immediately and drives the saga in the
   *                 background. The client is told "accepted", not "done".
   *                 Watch the order change state in the control panel -- that
   *                 visible lag IS eventual consistency, and it is the price
   *                 of not holding four services hostage to one HTTP request.
   */
  router.post('/orders', async (req, res) => {
    const input = parseOrThrow(createOrderSchema, req.body, 'create-order request');

    // Merge duplicate SKUs before pricing, so `[{A,1},{A,2}]` becomes `{A,3}`
    // rather than violating UNIQUE(order_id, sku) at the very last moment.
    const quantities = new Map<string, number>();
    for (const item of input.items) {
      quantities.set(item.sku, (quantities.get(item.sku) ?? 0) + item.quantity);
    }
    const skus = [...quantities.keys()];

    // ---- Cross-service READ. Happens BEFORE we open our transaction. -------
    //
    // Never hold a database transaction open across a network call. The remote
    // service could take its configured timeout to answer, and for that entire
    // time we would be holding locks in our own database, blocking unrelated
    // work and burning a connection. "Do I/O outside the transaction, do
    // writes inside it" is the rule, and it is one of the few places where
    // distributed systems make you write clearly-structured code by force.
    const prices = await fetchPrices(skus, logger);

    const orderId = newId('ord');
    enrichContext({ orderId });

    const items: OrderItem[] = skus.map((sku) => {
      const priced = prices.get(sku)!;
      const quantity = quantities.get(sku)!;
      return {
        id: newId('itm'),
        sku,
        productName: priced.productName,
        unitPriceCents: priced.unitPriceCents,
        quantity,
        lineTotalCents: priced.unitPriceCents * quantity,
      };
    });

    const totalCents = items.reduce((sum, i) => sum + i.lineTotalCents, 0);
    const correlationId = getContext()?.correlationId ?? orderId;

    // ---- LOCAL transaction. One database. Real ACID. ----------------------
    await withTransaction(
      pool,
      async (tx) => {
        await insertOrder(tx, {
          id: orderId,
          customerId: input.customerId,
          totalCents,
          currency: 'USD',
          coordinationMode: input.coordinationMode as CoordinationMode,
          correlationId,
          items,
        });
        await tx.query(`UPDATE orders SET simulate = $2::jsonb WHERE id = $1`, [
          orderId,
          JSON.stringify(input.simulate),
        ]);
      },
      { label: 'create-order', logger },
    );

    logger.info(
      { orderId, totalCents, itemCount: items.length, coordinationMode: input.coordinationMode },
      `order ${orderId} created in PENDING`,
    );

    const order = (await findOrderById(pool, orderId))!;
    const simulate = input.simulate as FailureSimulation;

    // ======================================================================
    // NAIVE: run the whole chain now, while the client waits.
    // ======================================================================
    if (input.coordinationMode === 'NAIVE') {
      try {
        await runNaiveFlow({ pool, order, simulate, logger });
      } catch (err) {
        const partial = await findOrderById(pool, orderId);
        await recordNaiveFailure({
          pool,
          orderId,
          currentStatus: partial?.status ?? 'UNKNOWN',
          err,
          logger,
        });

        // Report the failure honestly, and point at the mess. The `inspect`
        // hint is not decoration -- in a naive system, "go and look at four
        // databases by hand" is genuinely the only recovery procedure there is.
        const finalOrder = await findOrderById(pool, orderId);
        res.status(500).json({
          error: {
            code: 'NAIVE_FLOW_FAILED',
            message: err instanceof Error ? err.message : String(err),
            orderId,
            orderStatus: finalOrder?.status,
            warning:
              'Steps that already committed have NOT been undone. No compensation exists in NAIVE mode.',
            inspect: `npm run lab -- state ${orderId}`,
          },
          order: finalOrder,
        });
        return;
      }

      res.status(201).json({ order: await findOrderById(pool, orderId) });
      return;
    }

    // ======================================================================
    // ORCHESTRATED: hand off to the saga orchestrator and return immediately.
    // ======================================================================
    if (input.coordinationMode === 'ORCHESTRATED') {
      try {
        const saga = await serviceRequest<{ saga: { id: string } }>({
          method: 'POST',
          url: `${SAGA_URL}/sagas`,
          body: {
            orderId,
            customerId: order.customerId,
            amountCents: order.totalCents,
            items: order.items.map((i) => ({ sku: i.sku, quantity: i.quantity })),
            simulate,
          },
          target: 'saga-orchestrator',
          timeoutMs: 3_000,
          logger,
        });
        logger.info({ orderId, sagaId: saga.saga.id }, `saga ${saga.saga.id} started for ${orderId}`);
      } catch (err) {
        // The orchestrator is unreachable, so nothing will ever drive this
        // order. Better to fail loudly now than to leave a PENDING order that
        // silently never progresses -- an order stuck forever with no error
        // anywhere is far harder to notice than a 503.
        logger.error({ orderId, err }, 'could not start saga');
        await recordNaiveFailure({ pool, orderId, currentStatus: 'PENDING', err, logger });
        res.status(503).json({
          error: {
            code: 'SAGA_START_FAILED',
            message: 'Could not reach saga-orchestrator. Is it running? (npm run dev)',
            orderId,
          },
        });
        return;
      }
    }

    // 202 Accepted, not 201 Created: the work has been ACCEPTED, not finished.
    // The status code is telling the client the literal truth about a system
    // that is only eventually consistent.
    res.status(input.coordinationMode === 'ORCHESTRATED' ? 202 : 201).json({
      order: await findOrderById(pool, orderId),
      note:
        input.coordinationMode === 'ORCHESTRATED'
          ? 'Saga started. The order is PENDING now and will change state in the background.'
          : undefined,
    });
  });

  /** GET /orders/:id -- the order plus its full transition history. */
  router.get('/orders/:id', async (req, res) => {
    const orderId = req.params.id!;
    enrichContext({ orderId });

    const order = await findOrderById(pool, orderId);
    if (!order) throw new NotFoundError('Order', orderId);

    const history = await getStatusHistory(pool, orderId);
    res.json({ order, history });
  });

  /** GET /orders?customerId=&status=&limit= */
  router.get('/orders', async (req, res) => {
    const limit = Math.min(Number.parseInt(String(req.query.limit ?? '20'), 10) || 20, 100);
    const status = req.query.status as OrderStatus | undefined;
    if (status && !ORDER_STATUSES.includes(status)) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: `unknown status "${status}"` } });
      return;
    }

    const orders = await listOrders(pool, {
      customerId: req.query.customerId ? String(req.query.customerId) : undefined,
      status,
      limit,
    });
    res.json({ orders, count: orders.length });
  });

  /**
   * POST /orders/:id/cancel
   *
   * Phase 1 can only honour this from PENDING, where cancelling is free --
   * nothing has been reserved or charged, so there is nothing to undo and the
   * state machine goes straight to CANCELLED.
   *
   * Try it on an order that has been paid for and the state machine will
   * refuse: PAID -> CANCELLED is not a legal move. The only legal move is
   * PAID -> CANCELLING, and CANCELLING means "somebody now owes a refund and a
   * stock release". Phase 5 is where we build the somebody.
   */
  router.post('/orders/:id/cancel', async (req, res) => {
    const orderId = req.params.id!;
    enrichContext({ orderId });
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'cancelled by customer';

    const result = await withTransaction(
      pool,
      async (tx) =>
        transitionStatus(tx, {
          orderId,
          to: 'CANCELLED',
          reason,
          actor: 'order-service',
          failureReason: reason,
        }),
      { label: 'cancel-order', logger },
    );

    logger.info({ orderId, ...result }, `order ${orderId} cancelled`);
    const order = await findOrderById(pool, orderId);
    res.json({ order, transition: result });
  });

  /**
   * POST /orders/:id/transition
   *
   * order-service's participation API in the saga. The orchestrator owns the
   * saga; it does NOT own the order, so it cannot write to order_db. It asks.
   *
   * And order-service can say no. The state machine is enforced here, inside
   * the service that owns the data, exactly as it would be for any other
   * caller. That is the whole discipline: a coordinator coordinates, it does
   * not reach into participants and mutate them. If the orchestrator asks for
   * an illegal move -- because a duplicate command arrived, or because it is
   * working from stale state -- it gets a 409 and has to deal with it.
   */
  router.post('/orders/:id/transition', async (req, res) => {
    const orderId = req.params.id!;
    enrichContext({ orderId });

    const body = parseOrThrow(
      z.object({
        to: z.string().min(1),
        reason: z.string().default('saga step'),
        actor: z.string().default('saga-orchestrator'),
        sagaId: z.string().optional(),
        failureReason: z.string().optional(),
      }),
      req.body,
      'transition request',
    );

    const result = await withTransaction(
      pool,
      async (tx) =>
        transitionStatus(tx, {
          orderId,
          to: body.to as OrderStatus,
          reason: body.reason,
          actor: body.actor,
          sagaId: body.sagaId,
          failureReason: body.failureReason,
        }),
      { label: `transition-${body.to}`, logger },
    );

    logger.info({ orderId, ...result, actor: body.actor }, `${result.from} -> ${result.to}`);
    res.json({ transition: result, order: await findOrderById(pool, orderId) });
  });

  /**
   * GET /orders/_meta/state-machine
   *
   * The transition table, served over HTTP. Not something you would ship, but
   * being able to curl the rules while experimenting is worth a lot.
   */
  router.get('/orders/_meta/state-machine', async (_req, res) => {
    const { ORDER_TRANSITIONS } = await import('../domain/order-state-machine.js');
    res.json({ statuses: ORDER_STATUSES, transitions: ORDER_TRANSITIONS });
  });

  return router;
}
