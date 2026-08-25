-- ===========================================================================
-- order-service schema.  Database: order_db.  Owner: order-service, alone.
--
-- Everything order-service is allowed to know is in this file. Notice what is
-- absent: there is no `products` table, no `inventory` table, no `payments`
-- table. Order service holds a `sku` string and a price it was TOLD at order
-- time -- a copy of a fact owned by somebody else, frozen at a point in time.
--
-- That duplication is not sloppiness, it is the design. If order-service could
-- join to a live products table, changing a price would retroactively change
-- historical orders, and the two services could never be deployed, scaled or
-- restored independently again.
-- ===========================================================================

CREATE TABLE orders (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT        NOT NULL,

  -- The state machine lives in TypeScript (src/domain/order-state-machine.ts).
  -- This CHECK is the second line of defence: even a hand-written UPDATE in
  -- psql cannot put an order into a status that does not exist. It cannot
  -- enforce which transitions are legal -- only the application can do that,
  -- because legality depends on the CURRENT value.
  status            TEXT        NOT NULL CHECK (status IN (
                      'PENDING',
                      'INVENTORY_RESERVED',
                      'PAYMENT_PROCESSING',
                      'PAID',
                      'SHIPPING',
                      'COMPLETED',
                      'CANCELLING',
                      'CANCELLED',
                      'FAILED'
                    )),

  -- Money as integer cents. Never a float.
  total_cents       INTEGER     NOT NULL CHECK (total_cents >= 0),
  currency          TEXT        NOT NULL DEFAULT 'USD',

  -- How this order is being coordinated. The same API creates orders three
  -- ways so the approaches can be compared side by side on live data:
  --   NAIVE          Phase 2  - synchronous chain, no compensation. Broken.
  --   ORCHESTRATED   Phase 4  - central saga orchestrator.
  --   CHOREOGRAPHED  Phase 11 - services react to each other's events.
  coordination_mode TEXT        NOT NULL DEFAULT 'NAIVE'
                      CHECK (coordination_mode IN ('NAIVE', 'ORCHESTRATED', 'CHOREOGRAPHED')),

  -- Trace context, persisted. When you find a wrong order three days later,
  -- the row itself tells you which log lines explain it.
  correlation_id    TEXT        NOT NULL,
  saga_id           TEXT,

  -- Why the order ended badly. Populated on CANCELLED / FAILED.
  failure_reason    TEXT,

  -- Optimistic-concurrency counter, incremented on every status change.
  -- Phase 12 uses it to demonstrate lost updates.
  version           INTEGER     NOT NULL DEFAULT 1,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX orders_customer_idx      ON orders (customer_id, created_at DESC);
CREATE INDEX orders_status_idx        ON orders (status);
CREATE INDEX orders_correlation_idx   ON orders (correlation_id);
CREATE INDEX orders_saga_idx          ON orders (saga_id);


CREATE TABLE order_items (
  id                TEXT PRIMARY KEY,
  order_id          TEXT        NOT NULL REFERENCES orders (id) ON DELETE CASCADE,

  -- A foreign key to another service's data that Postgres cannot enforce,
  -- because that data lives in a different server. Referential integrity
  -- across a service boundary is the application's job now, and it is
  -- eventually consistent at best. This single column is the whole problem
  -- of distributed data in miniature.
  sku               TEXT        NOT NULL,

  -- Copied from the catalogue at order time and never refreshed.
  product_name      TEXT        NOT NULL,
  unit_price_cents  INTEGER     NOT NULL CHECK (unit_price_cents >= 0),
  quantity          INTEGER     NOT NULL CHECK (quantity > 0),
  line_total_cents  INTEGER     NOT NULL CHECK (line_total_cents >= 0),

  -- One line per SKU per order; quantities merge instead of duplicating.
  UNIQUE (order_id, sku)
);

CREATE INDEX order_items_order_idx ON order_items (order_id);


-- Append-only audit log of every state transition this order ever made.
--
-- The `status` column on `orders` tells you where the order is NOW. This table
-- tells you how it got there, which is the only thing that helps at 3am. In a
-- saga, "PENDING -> INVENTORY_RESERVED -> PAID -> CANCELLING -> CANCELLED" and
-- "PENDING -> CANCELLED" are wildly different stories that end in the same
-- final status.
CREATE TABLE order_status_history (
  seq               BIGSERIAL   PRIMARY KEY,
  order_id          TEXT        NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  from_status       TEXT,                      -- NULL for the very first row
  to_status         TEXT        NOT NULL,
  reason            TEXT,
  -- WHO caused this transition: 'order-service', 'saga-orchestrator',
  -- 'inventory-service', 'operator'. In choreography (Phase 11) this is often
  -- the only way to work out who moved an order and why.
  actor             TEXT        NOT NULL,
  correlation_id    TEXT,
  request_id        TEXT,
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX order_status_history_order_idx ON order_status_history (order_id, seq);
