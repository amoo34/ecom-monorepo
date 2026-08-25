import { setTimeout as sleep } from 'node:timers/promises';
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
} from '@saga/shared';

const createSchema = z.object({
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  destination: z.string().default('1 Test Street, Springfield'),
  sagaId: z.string().optional(),
});

const cancelSchema = z.object({
  orderId: z.string().min(1),
  reason: z.string().default('saga compensation'),
});

interface ShipmentRow {
  id: string;
  order_id: string;
  customer_id: string;
  status: string;
  tracking_number: string | null;
  carrier: string | null;
  destination: string;
  failure_reason: string | null;
  correlation_id: string | null;
  saga_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export function shipmentsRouter(db: Db, logger: Logger): Router {
  const router = Router();

  /**
   * POST /shipments -- the LAST forward step, and therefore the most expensive
   * one to fail.
   *
   * By the time this runs, stock is held and the customer's card has been
   * charged. A failure here has to be undone across two other services and one
   * external payment provider. That is why Scenario 4 -- "shipping fails" -- is
   * the canonical saga example: it is the failure with the longest tail.
   */
  router.post('/shipments', async (req, res) => {
    const input = parseOrThrow(createSchema, req.body, 'create-shipment request');
    const sim = decodeSimulation(req.headers[SIMULATE_HEADER]);
    enrichContext({ orderId: input.orderId, sagaId: input.sagaId });

    if (sim.shipping === 'timeout') {
      logger.warn({ orderId: input.orderId }, 'INJECTED: carrier hang - caller will time out');
      await sleep(30_000);
    }

    if (sim.shipping === 'fail') {
      // Record the failed attempt before throwing. A shipment that was
      // attempted and refused is a fact worth keeping -- if we only threw, the
      // shipping service would have no memory that this order ever reached it.
      const id = newId('shp');
      const ctx = getContext();
      await withTransaction(
        db,
        async (tx) => {
          await tx.query(
            `INSERT INTO shipments
               (id, order_id, customer_id, status, destination, failure_reason, correlation_id, saga_id)
             VALUES ($1, $2, $3, 'FAILED', $4, $5, $6, $7)`,
            [
              id,
              input.orderId,
              input.customerId,
              input.destination,
              'carrier_unavailable (injected)',
              ctx?.correlationId ?? null,
              input.sagaId ?? null,
            ],
          );
        },
        { label: 'shipment-failed', logger },
      );

      logger.error({ orderId: input.orderId, shipmentId: id }, 'INJECTED: shipment creation failed');
      throw new InjectedFailureError('Carrier unavailable: could not create shipment', 'PERMANENT', {
        orderId: input.orderId,
        shipmentId: id,
      });
    }

    const id = newId('shp');
    const trackingNumber = `TRK${Math.random().toString(36).slice(2, 11).toUpperCase()}`;
    const ctx = getContext();

    await withTransaction(
      db,
      async (tx) => {
        await tx.query(
          `INSERT INTO shipments
             (id, order_id, customer_id, status, tracking_number, carrier, destination, correlation_id, saga_id)
           VALUES ($1, $2, $3, 'CREATED', $4, 'FakeCarrier', $5, $6, $7)`,
          [
            id,
            input.orderId,
            input.customerId,
            trackingNumber,
            input.destination,
            ctx?.correlationId ?? null,
            input.sagaId ?? null,
          ],
        );
      },
      { label: 'create-shipment', logger },
    );

    logger.info({ orderId: input.orderId, shipmentId: id, trackingNumber }, `shipment created for ${input.orderId}`);
    res.status(201).json({ shipment: { id, orderId: input.orderId, status: 'CREATED', trackingNumber } });
  });

  /**
   * POST /shipments/cancel -- the compensating action.
   *
   * Only possible while the parcel is still in the warehouse. Once a shipment
   * is DISPATCHED, no software can recall it, and the compensating action
   * changes shape entirely: intercept, accept the loss, or raise a return.
   *
   * Idempotent, and treats "there is nothing to cancel" as success.
   */
  router.post('/shipments/cancel', async (req, res) => {
    const input = parseOrThrow(cancelSchema, req.body, 'cancel-shipment request');
    enrichContext({ orderId: input.orderId });

    const result = await withTransaction(
      db,
      async (tx) => {
        const { rows } = await tx.query<{ id: string; status: string }>(
          `SELECT id, status FROM shipments WHERE order_id = $1 FOR UPDATE`,
          [input.orderId],
        );

        let cancelled = 0;
        for (const s of rows) {
          if (s.status === 'CANCELLED' || s.status === 'FAILED') continue; // already fine
          if (s.status === 'DISPATCHED' || s.status === 'DELIVERED') {
            throw new ConflictError(
              `Shipment ${s.id} is ${s.status} and cannot be cancelled. The parcel has left the warehouse; ` +
                `this needs a return authorisation, which is a different business process.`,
              { shipmentId: s.id, status: s.status },
            );
          }
          await tx.query(
            `UPDATE shipments SET status = 'CANCELLED', failure_reason = $2, updated_at = now() WHERE id = $1`,
            [s.id, input.reason],
          );
          cancelled++;
        }
        return { cancelled, total: rows.length };
      },
      { label: 'cancel-shipment', logger },
    );

    logger.info({ orderId: input.orderId, ...result }, `cancelled shipments for ${input.orderId}`);
    res.json({ orderId: input.orderId, ...result });
  });

  router.get('/shipments', async (req, res) => {
    const orderId = req.query.orderId ? String(req.query.orderId) : null;
    const { rows } = await db.query<ShipmentRow>(
      `SELECT * FROM shipments WHERE ($1::text IS NULL OR order_id = $1) ORDER BY created_at DESC LIMIT 100`,
      [orderId],
    );
    res.json({ shipments: rows.map(toShipment), count: rows.length });
  });

  router.get('/shipments/:id', async (req, res) => {
    const { rows } = await db.query<ShipmentRow>(`SELECT * FROM shipments WHERE id = $1`, [req.params.id!]);
    const shipment = rows[0];
    if (!shipment) throw new NotFoundError('Shipment', req.params.id!);
    res.json({ shipment: toShipment(shipment) });
  });

  return router;
}

function toShipment(r: ShipmentRow) {
  return {
    id: r.id,
    orderId: r.order_id,
    customerId: r.customer_id,
    status: r.status,
    trackingNumber: r.tracking_number,
    carrier: r.carrier,
    destination: r.destination,
    failureReason: r.failure_reason,
    correlationId: r.correlation_id,
    sagaId: r.saga_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
