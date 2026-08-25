-- ===========================================================================
-- shipping-service schema.  Database: shipping_db.  Owner: shipping-service.
--
-- Shipping is last in the chain, which makes it the most interesting place for
-- something to go wrong: by the time shipping fails, inventory is held AND the
-- customer's card has been charged. Every earlier step now needs undoing, in
-- reverse order, across two other services. That is Scenario 4, and it is the
-- scenario the entire Saga pattern exists to answer.
-- ===========================================================================

CREATE TABLE shipments (
  id                 TEXT PRIMARY KEY,
  order_id           TEXT        NOT NULL,
  customer_id        TEXT        NOT NULL,

  status             TEXT        NOT NULL CHECK (status IN (
                       'PENDING',
                       'CREATED',
                       'DISPATCHED',
                       'DELIVERED',
                       'CANCELLED',
                       'FAILED'
                     )),

  -- Where the carrier says the parcel is. Null until a label is bought.
  tracking_number    TEXT,
  carrier            TEXT,
  destination        TEXT        NOT NULL,

  failure_reason     TEXT,

  correlation_id     TEXT,
  saga_id            TEXT,

  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX shipments_order_idx       ON shipments (order_id);
CREATE INDEX shipments_correlation_idx ON shipments (correlation_id);
CREATE INDEX shipments_saga_idx        ON shipments (saga_id);

-- A note on compensating a shipment, for when Phase 5 gets here:
--
-- CANCELLED is only reachable while the parcel is still in the warehouse. Once
-- a shipment is DISPATCHED, "cancel" is no longer available -- you cannot
-- un-hand a box to a courier. The compensating action changes shape entirely:
-- it becomes "intercept the parcel", or "accept the loss", or "raise a return
-- authorisation", each with different cost and different latency.
--
-- This is what people mean when they say compensating transactions are
-- business logic, not infrastructure. There is no generic framework that can
-- decide, for your company, what undoing a dispatched parcel means.
