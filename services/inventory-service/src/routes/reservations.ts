import { Router } from 'express';
import { z } from 'zod';
import { enrichContext, getContext, type Logger } from '@saga/observability';
import {
  ConflictError,
  decodeSimulation,
  InjectedFailureError,
  newId,
  NotFoundError,
  parseOrThrow,
  SIMULATE_HEADER,
  withTransaction,
  type Db,
  type Tx,
} from '@saga/shared';

const reserveSchema = z.object({
  orderId: z.string().min(1),
  items: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().positive() })).min(1),
  sagaId: z.string().optional(),
});

const releaseSchema = z.object({
  orderId: z.string().min(1),
  reason: z.string().default('saga compensation'),
});

export function reservationsRouter(pool: Db, logger: Logger): Router {
  const router = Router();

  /**
   * POST /reservations -- hold stock for an order.
   *
   * The forward step. Its compensating action is POST /reservations/release.
   */
  router.post('/reservations', async (req, res) => {
    const input = parseOrThrow(reserveSchema, req.body, 'reserve request');
    const sim = decodeSimulation(req.headers[SIMULATE_HEADER]);
    enrichContext({ orderId: input.orderId, sagaId: input.sagaId });

    if (sim.inventory === 'fail') {
      logger.warn({ orderId: input.orderId }, 'INJECTED: inventory reservation failure');
      throw new InjectedFailureError('Injected inventory failure', 'PERMANENT', { orderId: input.orderId });
    }

    const reservations = await withTransaction(
      pool,
      async (tx) => {
        const created = [];
        for (const item of input.items) {
          created.push(await reserveOne(tx, { ...item, orderId: input.orderId, sagaId: input.sagaId }, logger));
        }
        return created;
      },
      { label: 'reserve-inventory', logger },
    );

    logger.info(
      { orderId: input.orderId, count: reservations.length },
      `reserved stock for ${input.orderId}`,
    );
    res.status(201).json({ reservations });
  });

  /**
   * POST /reservations/release -- THE COMPENSATING TRANSACTION.
   *
   * Note what it is not: it is not an UPDATE that reverses the earlier one, and
   * it is certainly not a rollback. It is a new transaction, committed now,
   * that returns held stock to the available pool and records that it did so.
   * The original reservation row survives with status RELEASED. History is
   * append-only.
   *
   * Note also that it is IDEMPOTENT BY CONSTRUCTION: releasing a reservation
   * that is already RELEASED is a no-op, not an error. Compensation gets
   * retried more than any other operation in a saga -- it runs precisely when
   * things are already going wrong -- so a compensating action that cannot
   * tolerate being called twice is not finished.
   */
  router.post('/reservations/release', async (req, res) => {
    const input = parseOrThrow(releaseSchema, req.body, 'release request');
    enrichContext({ orderId: input.orderId });

    const result = await withTransaction(
      pool,
      async (tx) => {
        const { rows } = await tx.query<{ id: string; sku: string; quantity: number; status: string }>(
          `SELECT id, sku, quantity, status FROM reservations
            WHERE order_id = $1 FOR UPDATE`,
          [input.orderId],
        );

        let released = 0;
        let alreadyReleased = 0;

        for (const r of rows) {
          if (r.status === 'RELEASED') {
            alreadyReleased++;
            continue; // idempotent: someone already compensated this
          }
          if (r.status === 'CONFIRMED') {
            // The goods shipped. Stock is gone from the warehouse, and no
            // amount of database work brings it back -- this is a RETURN now,
            // not a release. Refuse loudly rather than silently corrupting.
            throw new ConflictError(
              `Reservation ${r.id} is CONFIRMED (goods dispatched) and cannot be released. ` +
                `This requires a return, not a compensation.`,
              { reservationId: r.id, sku: r.sku },
            );
          }

          await tx.query(
            `UPDATE inventory
                SET quantity_reserved = quantity_reserved - $2,
                    version = version + 1,
                    updated_at = now()
              WHERE sku = $1`,
            [r.sku, r.quantity],
          );
          await tx.query(
            `UPDATE reservations SET status = 'RELEASED', released_reason = $2, updated_at = now()
              WHERE id = $1`,
            [r.id, input.reason],
          );
          released++;
        }

        return { released, alreadyReleased, total: rows.length };
      },
      { label: 'release-inventory', logger },
    );

    logger.info({ orderId: input.orderId, ...result }, `released stock for ${input.orderId}`);
    res.json({ orderId: input.orderId, ...result });
  });

  /**
   * POST /reservations/confirm -- the goods actually shipped.
   *
   * The hold becomes a real reduction in physical stock. After this point the
   * reservation can no longer be compensated: on_hand has genuinely decreased
   * because a box left the building.
   */
  router.post('/reservations/confirm', async (req, res) => {
    const orderId = String(req.body?.orderId ?? '');
    if (!orderId) throw new NotFoundError('Order', '(missing orderId)');
    enrichContext({ orderId });

    const result = await withTransaction(
      pool,
      async (tx) => {
        const { rows } = await tx.query<{ id: string; sku: string; quantity: number; status: string }>(
          `SELECT id, sku, quantity, status FROM reservations WHERE order_id = $1 FOR UPDATE`,
          [orderId],
        );
        let confirmed = 0;
        for (const r of rows) {
          if (r.status !== 'RESERVED') continue;
          await tx.query(
            `UPDATE inventory
                SET quantity_on_hand  = quantity_on_hand  - $2,
                    quantity_reserved = quantity_reserved - $2,
                    version = version + 1,
                    updated_at = now()
              WHERE sku = $1`,
            [r.sku, r.quantity],
          );
          await tx.query(`UPDATE reservations SET status = 'CONFIRMED', updated_at = now() WHERE id = $1`, [r.id]);
          confirmed++;
        }
        return { confirmed, total: rows.length };
      },
      { label: 'confirm-inventory', logger },
    );

    logger.info({ orderId, ...result }, `confirmed stock for ${orderId}`);
    res.json({ orderId, ...result });
  });

  /** GET /reservations?orderId= */
  router.get('/reservations', async (req, res) => {
    const orderId = req.query.orderId ? String(req.query.orderId) : null;
    const { rows } = await pool.query(
      `SELECT id, order_id, sku, quantity, status, released_reason, saga_id, created_at, updated_at
         FROM reservations
        WHERE ($1::text IS NULL OR order_id = $1)
        ORDER BY created_at DESC LIMIT 100`,
      [orderId],
    );
    res.json({
      reservations: rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        sku: r.sku,
        quantity: r.quantity,
        status: r.status,
        releasedReason: r.released_reason,
        sagaId: r.saga_id,
        createdAt: r.created_at.toISOString(),
      })),
      count: rows.length,
    });
  });

  return router;
}

/**
 * ###########################################################################
 * ⚠️  PHASE 12 WILL FIX THIS FUNCTION. IT CONTAINS A DELIBERATE RACE.
 * ###########################################################################
 *
 * Look at the shape of what happens below:
 *
 *      1. SELECT the current numbers            (read)
 *      2. decide, in JavaScript, if there is enough  (think)
 *      3. UPDATE ... SET quantity_reserved = <a number we computed>  (write)
 *
 * Read-modify-write, with the decision made in application memory and the
 * result written back as an ABSOLUTE value. There is no lock held between
 * steps 1 and 3.
 *
 * Two requests for the last unit of SKU-LASTONE can both execute step 1,
 * both see `reserved = 0, available = 1`, both conclude "yes, there is one
 * left", and both write `quantity_reserved = 1`. The second write silently
 * overwrites the first. Result: TWO reservation rows, ONE unit of stock held.
 * One customer is going to be disappointed, and nothing in the database
 * noticed -- the CHECK constraint is satisfied, because 1 <= 1.
 *
 * This is a LOST UPDATE, and it is the most common concurrency bug in
 * inventory code. Phase 12 fixes it with SELECT ... FOR UPDATE and shows the
 * optimistic alternative using the `version` column.
 */
async function reserveOne(
  tx: Tx,
  args: { orderId: string; sku: string; quantity: number; sagaId?: string },
  logger: Logger,
): Promise<{ id: string; sku: string; quantity: number; status: string }> {
  // 1. READ -- note the absence of FOR UPDATE.
  const { rows } = await tx.query<{ quantity_on_hand: number; quantity_reserved: number }>(
    `SELECT quantity_on_hand, quantity_reserved FROM inventory WHERE sku = $1`,
    [args.sku],
  );
  const stock = rows[0];
  if (!stock) throw new NotFoundError('Inventory record', args.sku);

  // 2. DECIDE -- in application memory, on data that may already be stale.
  const available = stock.quantity_on_hand - stock.quantity_reserved;
  if (available < args.quantity) {
    logger.warn(
      { sku: args.sku, requested: args.quantity, available },
      `insufficient stock for ${args.sku}`,
    );
    throw new ConflictError(
      `Insufficient stock for ${args.sku}: requested ${args.quantity}, available ${available}`,
      { sku: args.sku, requested: args.quantity, available },
    );
  }

  // 3. WRITE an absolute value computed from the stale read. The bug.
  const newReserved = stock.quantity_reserved + args.quantity;
  await tx.query(
    `UPDATE inventory SET quantity_reserved = $2, version = version + 1, updated_at = now() WHERE sku = $1`,
    [args.sku, newReserved],
  );

  const id = newId('res');
  const ctx = getContext();
  await tx.query(
    `INSERT INTO reservations (id, order_id, sku, quantity, status, correlation_id, saga_id)
     VALUES ($1, $2, $3, $4, 'RESERVED', $5, $6)`,
    [id, args.orderId, args.sku, args.quantity, ctx?.correlationId ?? null, args.sagaId ?? null],
  );

  return { id, sku: args.sku, quantity: args.quantity, status: 'RESERVED' };
}
