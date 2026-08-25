-- ===========================================================================
-- payment-service schema.  Database: payment_db.  Owner: payment-service.
--
-- This is the service where getting it wrong costs real money, which is why
-- every hard distributed-systems problem in this project shows up here first.
-- ===========================================================================

CREATE TABLE payments (
  id                 TEXT PRIMARY KEY,

  -- Another cross-service reference Postgres cannot enforce. payment_db has no
  -- orders table to point at. If order-service loses this order, this row
  -- becomes an orphan that no constraint will ever catch.
  order_id           TEXT        NOT NULL,
  customer_id        TEXT        NOT NULL,

  amount_cents       INTEGER     NOT NULL CHECK (amount_cents > 0),
  currency           TEXT        NOT NULL DEFAULT 'USD',

  -- AUTHORIZED and CAPTURED are separate states because real card payments
  -- separate them, and that separation is a gift to saga design: authorising
  -- holds funds without moving them, so "compensating" an authorisation is a
  -- void rather than a refund. Cheaper, faster, and invisible to the customer.
  --
  -- UNKNOWN is the state that makes this project worth building. It means:
  -- we sent a charge request and never learned the outcome. The money may or
  -- may not have moved. It is NOT a synonym for FAILED, and any code that
  -- treats it as one will eventually refund a customer who was never charged.
  -- Reaching UNKNOWN obliges us to go and ASK the provider what happened,
  -- which is why real payment providers all offer a lookup-by-idempotency-key
  -- endpoint.
  status             TEXT        NOT NULL CHECK (status IN (
                       'PENDING',
                       'AUTHORIZED',
                       'CAPTURED',
                       'FAILED',
                       'VOIDED',
                       'REFUNDED',
                       'UNKNOWN'
                     )),

  -- The id the (fake) payment provider gave us. Our proof that money moved.
  provider_reference TEXT,
  failure_reason     TEXT,

  correlation_id     TEXT,
  saga_id            TEXT,

  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Deliberately NOT unique. Phase 2 will let the same order be charged twice
-- and we are going to watch it happen. Phase 8 adds the idempotency key and
-- the unique constraint that makes a second charge impossible.
CREATE INDEX payments_order_idx       ON payments (order_id);
CREATE INDEX payments_correlation_idx ON payments (correlation_id);
CREATE INDEX payments_saga_idx        ON payments (saga_id);


-- ---------------------------------------------------------------------------
-- Refunds: the compensating transaction for a capture.
-- ---------------------------------------------------------------------------
--
-- A refund is a NEW transaction, not a rollback. This is the single most
-- important idea in the Saga pattern and this table is where it becomes
-- concrete: the original payment row is never deleted, never reverted, never
-- "undone". It stays CAPTURED forever, and a second row appears saying money
-- went back the other way.
--
-- The customer's statement shows both. The bank shows both. History is
-- append-only in the real world, and a compensating transaction is how you
-- model "undo" in a system that cannot rewrite the past.
--
-- attempt_count and last_error exist because compensation can FAIL (Scenario
-- 10). A refund that will not go through is not something you can roll back
-- out of -- the payment already happened. All you can do is keep trying, and
-- eventually escalate to a human.
CREATE TABLE refunds (
  id             TEXT PRIMARY KEY,
  payment_id     TEXT        NOT NULL REFERENCES payments (id),
  order_id       TEXT        NOT NULL,

  amount_cents   INTEGER     NOT NULL CHECK (amount_cents > 0),
  currency       TEXT        NOT NULL DEFAULT 'USD',

  status         TEXT        NOT NULL CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  reason         TEXT        NOT NULL,

  attempt_count  INTEGER     NOT NULL DEFAULT 0,
  last_error     TEXT,
  next_attempt_at TIMESTAMPTZ,

  correlation_id TEXT,
  saga_id        TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX refunds_payment_idx ON refunds (payment_id);
CREATE INDEX refunds_order_idx   ON refunds (order_id);
CREATE INDEX refunds_pending_idx ON refunds (next_attempt_at) WHERE status = 'PENDING';
