-- ===========================================================================
-- Reservations: stock promised to an order that has not shipped yet.
--
-- A reservation is the inventory service's half of a saga step. It is created
-- when the saga moves forward, and it must be releasable when the saga moves
-- backward -- which is why it is a ROW, not a decrement.
--
-- If reserving simply did `quantity_on_hand = quantity_on_hand - 1`, there
-- would be no record of WHO holds the stock or WHY, and releasing it later
-- would be indistinguishable from a delivery arriving. The row is what makes
-- compensation possible at all.
-- ===========================================================================

CREATE TABLE reservations (
  id             TEXT PRIMARY KEY,

  -- Cross-service reference. No foreign key exists, or can.
  order_id       TEXT        NOT NULL,
  sku            TEXT        NOT NULL REFERENCES products (sku),
  quantity       INTEGER     NOT NULL CHECK (quantity > 0),

  -- RESERVED   stock is held, order still in flight
  -- CONFIRMED  the goods shipped; the hold became a real reduction in on_hand
  -- RELEASED   the saga compensated; stock returned to the available pool
  status         TEXT        NOT NULL CHECK (status IN ('RESERVED', 'CONFIRMED', 'RELEASED')),

  released_reason TEXT,

  correlation_id TEXT,
  saga_id        TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX reservations_order_idx  ON reservations (order_id);
CREATE INDEX reservations_sku_idx    ON reservations (sku, status);
CREATE INDEX reservations_saga_idx   ON reservations (saga_id);

-- Deliberately absent until Phase 8:
--
--   ALTER TABLE reservations ADD COLUMN idempotency_key TEXT;
--   CREATE UNIQUE INDEX reservations_idem_idx ON reservations (idempotency_key);
--
-- Without it, sending the same reserve command twice creates TWO reservations
-- and holds twice the stock. We are leaving that possible on purpose so
-- Phase 8 can demonstrate it before fixing it.
