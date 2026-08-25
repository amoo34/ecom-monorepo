-- ===========================================================================
-- notification-service schema.  Database: notification_db.
--
-- Notification looks like the trivial service and is secretly the best teacher
-- of idempotency, for one reason: SENDING AN EMAIL CANNOT BE COMPENSATED.
--
-- A stock reservation can be released. A payment can be refunded. A shipment
-- can be cancelled. An email that has landed in a customer's inbox is gone --
-- there is no compensating transaction, no "unsend", no framework feature that
-- saves you. If a duplicate event makes you send "Your order is confirmed"
-- twice, the customer has been told twice and that is now simply true.
--
-- So notification is the one service where at-least-once delivery is not an
-- inconvenience to be papered over, but a real, visible, customer-facing
-- correctness problem. Phase 8's inbox pattern lives or dies here.
-- ===========================================================================

CREATE TABLE notifications (
  id             TEXT PRIMARY KEY,

  order_id       TEXT        NOT NULL,
  recipient      TEXT        NOT NULL,

  kind           TEXT        NOT NULL CHECK (kind IN (
                   'ORDER_CONFIRMATION',
                   'ORDER_CANCELLED',
                   'PAYMENT_RECEIVED',
                   'PAYMENT_FAILED',
                   'REFUND_ISSUED',
                   'SHIPMENT_DISPATCHED'
                 )),

  subject        TEXT        NOT NULL,
  body           TEXT        NOT NULL,

  status         TEXT        NOT NULL CHECK (status IN ('SENT', 'FAILED')),
  failure_reason TEXT,

  -- Which event caused this send. From Phase 8 this becomes the deduplication
  -- key -- see the note below.
  source_event_id TEXT,

  correlation_id TEXT,
  saga_id        TEXT,

  sent_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX notifications_order_idx       ON notifications (order_id);
CREATE INDEX notifications_correlation_idx ON notifications (correlation_id);

-- Deliberately absent until Phase 8:
--
--   CREATE UNIQUE INDEX notifications_dedupe_idx
--     ON notifications (source_event_id) WHERE source_event_id IS NOT NULL;
--
-- One line, and duplicate delivery stops being able to send a second email --
-- because the INSERT that would have accompanied it fails. We are leaving it
-- out on purpose so that Scenario 6 can show two identical emails in this
-- table first. Seeing the duplicate row is worth more than being told about it.
