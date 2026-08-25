import { Router } from 'express';
import { z } from 'zod';
import { enrichContext, getContext, type Logger } from '@saga/observability';
import {
  decodeSimulation,
  newId,
  parseOrThrow,
  SIMULATE_HEADER,
  withTransaction,
  type Db,
} from '@saga/shared';

const sendSchema = z.object({
  orderId: z.string().min(1),
  recipient: z.string().default('customer@example.com'),
  kind: z.enum([
    'ORDER_CONFIRMATION',
    'ORDER_CANCELLED',
    'PAYMENT_RECEIVED',
    'PAYMENT_FAILED',
    'REFUND_ISSUED',
    'SHIPMENT_DISPATCHED',
  ]),
  subject: z.string().optional(),
  body: z.string().optional(),
  sourceEventId: z.string().optional(),
  sagaId: z.string().optional(),
});

const TEMPLATES: Record<string, { subject: string; body: string }> = {
  ORDER_CONFIRMATION: { subject: 'Your order is confirmed', body: 'Thanks! Your order is on its way.' },
  ORDER_CANCELLED: { subject: 'Your order was cancelled', body: 'We were unable to complete your order.' },
  PAYMENT_RECEIVED: { subject: 'Payment received', body: 'We have received your payment.' },
  PAYMENT_FAILED: { subject: 'Payment problem', body: 'We could not process your payment.' },
  REFUND_ISSUED: { subject: 'Refund issued', body: 'Your refund is on its way back to you.' },
  SHIPMENT_DISPATCHED: { subject: 'Your order has shipped', body: 'Track your parcel with the link inside.' },
};

export function notificationsRouter(db: Db, logger: Logger): Router {
  const router = Router();

  /**
   * POST /notifications -- "send" an email.
   *
   * The fake provider is a log line, but treat it as if it were real, because
   * the property that matters is real: THIS ACTION CANNOT BE COMPENSATED.
   *
   * Every other service in this system can undo its work. Inventory releases,
   * payment refunds, shipping cancels. Notification cannot. Once the customer
   * has read "Your order is confirmed", no database write makes that untrue.
   *
   * Two consequences the rest of the project keeps running into:
   *
   *   1. Notifications belong at the END of a saga, after the outcome is
   *      certain -- never in the middle, where a later step might invalidate
   *      what you already told the customer.
   *
   *   2. Duplicate delivery is a customer-visible correctness bug here, not an
   *      efficiency problem. Phase 8's dedupe index matters more in this
   *      service than anywhere else.
   */
  router.post('/notifications', async (req, res) => {
    const input = parseOrThrow(sendSchema, req.body, 'send-notification request');
    const sim = decodeSimulation(req.headers[SIMULATE_HEADER]);
    enrichContext({ orderId: input.orderId, sagaId: input.sagaId });

    const template = TEMPLATES[input.kind]!;
    const subject = input.subject ?? template.subject;
    const body = input.body ?? template.body;

    // How many times to "send". >1 simulates duplicate event delivery.
    //
    // NOTE: there is nothing stopping the second send. No dedupe table, no
    // unique index, no check. Phase 8 adds one; until then this is how you
    // will watch a customer receive the same email twice.
    const sendCount = sim.notification === 'duplicate' ? 2 : 1;
    const sent: string[] = [];

    for (let attempt = 0; attempt < sendCount; attempt++) {
      const id = newId('ntf');
      const ctx = getContext();

      await withTransaction(
        db,
        async (tx) => {
          await tx.query(
            `INSERT INTO notifications
               (id, order_id, recipient, kind, subject, body, status, source_event_id, correlation_id, saga_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'SENT', $7, $8, $9)`,
            [
              id,
              input.orderId,
              input.recipient,
              input.kind,
              subject,
              body,
              input.sourceEventId ?? null,
              ctx?.correlationId ?? null,
              input.sagaId ?? null,
            ],
          );
        },
        { label: 'send-notification', logger },
      );

      sent.push(id);
      logger.info(
        { orderId: input.orderId, kind: input.kind, recipient: input.recipient, notificationId: id },
        `📧 EMAIL SENT to ${input.recipient}: "${subject}"`,
      );
    }

    if (sendCount > 1) {
      logger.error(
        { orderId: input.orderId, kind: input.kind, count: sendCount },
        `INJECTED DUPLICATE: the customer received "${subject}" ${sendCount} times. This cannot be undone.`,
      );
    }

    res.status(201).json({ sent: sent.length, notificationIds: sent, kind: input.kind });
  });

  router.get('/notifications', async (req, res) => {
    const orderId = req.query.orderId ? String(req.query.orderId) : null;
    const { rows } = await db.query(
      `SELECT * FROM notifications WHERE ($1::text IS NULL OR order_id = $1) ORDER BY sent_at DESC LIMIT 100`,
      [orderId],
    );
    res.json({
      notifications: rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        recipient: r.recipient,
        kind: r.kind,
        subject: r.subject,
        body: r.body,
        status: r.status,
        failureReason: r.failure_reason,
        sourceEventId: r.source_event_id,
        correlationId: r.correlation_id,
        sagaId: r.saga_id,
        sentAt: r.sent_at.toISOString(),
      })),
      count: rows.length,
    });
  });

  return router;
}
