-- ===========================================================================
-- saga-orchestrator schema.  Database: saga_db.  Owner: saga-orchestrator.
--
-- SAGA STATE IS DATA, AND DATA NEEDS AN OWNER.
--
-- This is the idea people skip, and skipping it is what turns a saga into an
-- unreliable script. A saga is a long-running process that outlives the HTTP
-- request that started it, spans several services, and must survive the
-- orchestrator being restarted, redeployed or killed halfway through.
--
-- Which means it CANNOT live in memory. Not in a variable, not in a promise
-- chain, not in a job queue's payload alone. If the orchestrator dies between
-- "payment captured" and "shipment created", the only thing that can tell the
-- restarted process what it was doing -- and what it now owes the customer --
-- is a row in a database.
--
-- These two tables are the difference between a saga and a shell script.
-- ===========================================================================

CREATE TABLE saga_instances (
  id             TEXT PRIMARY KEY,
  saga_type      TEXT        NOT NULL DEFAULT 'CREATE_ORDER',

  -- The business entity this saga is about. Not a foreign key: orders live in
  -- another database entirely.
  order_id       TEXT        NOT NULL,
  customer_id    TEXT        NOT NULL,
  amount_cents   INTEGER     NOT NULL,

  -- STARTED       just created, no step has run
  -- RUNNING       executing forward steps
  -- COMPLETED     every forward step succeeded. Terminal, happy.
  -- COMPENSATING  a step failed; undoing the ones that succeeded, in reverse
  -- COMPENSATED   compensation finished cleanly. Terminal, sad but consistent.
  -- FAILED        COMPENSATION ITSELF FAILED. Terminal, and genuinely broken.
  --               A human has to fix this. It is the state that proves a saga
  --               is not a transaction -- there is no guaranteed way back.
  state          TEXT        NOT NULL CHECK (state IN (
                   'STARTED', 'RUNNING', 'COMPLETED', 'COMPENSATING', 'COMPENSATED', 'FAILED'
                 )),

  -- Index into the step list. On failure, compensation walks BACKWARDS from
  -- here, which is why it must be persisted rather than inferred.
  current_step   INTEGER     NOT NULL DEFAULT 0,

  -- The saga's input. Persisted because the triggering request is long gone by
  -- the time later steps run.
  payload        JSONB       NOT NULL DEFAULT '{}'::jsonb,

  failure_reason TEXT,
  correlation_id TEXT        NOT NULL,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ
);

CREATE INDEX saga_instances_order_idx       ON saga_instances (order_id);
CREATE INDEX saga_instances_state_idx       ON saga_instances (state);
CREATE INDEX saga_instances_correlation_idx ON saga_instances (correlation_id);

-- Sagas stuck mid-flight. In Phase 9 a recovery process sweeps this index and
-- re-drives anything abandoned by a crashed orchestrator.
CREATE INDEX saga_instances_in_flight_idx ON saga_instances (updated_at)
  WHERE state IN ('STARTED', 'RUNNING', 'COMPENSATING');


-- ---------------------------------------------------------------------------
-- Every attempt at every step, forward and backward.
-- ---------------------------------------------------------------------------
--
-- Append-mostly. This table answers the question you will actually be asked
-- when something goes wrong: "what did the system DO, in what order, and what
-- did each participant say back?"
--
-- `direction` is what makes compensation legible. The same saga produces
-- FORWARD rows on the way up and COMPENSATION rows on the way down, and seeing
-- them interleaved in one ordered list is the clearest possible picture of
-- what a saga is.
CREATE TABLE saga_steps (
  seq            BIGSERIAL   PRIMARY KEY,
  saga_id        TEXT        NOT NULL REFERENCES saga_instances (id) ON DELETE CASCADE,

  step_name      TEXT        NOT NULL,
  step_index     INTEGER     NOT NULL,
  direction      TEXT        NOT NULL CHECK (direction IN ('FORWARD', 'COMPENSATION')),

  status         TEXT        NOT NULL CHECK (status IN ('RUNNING', 'SUCCESS', 'FAILED', 'SKIPPED')),

  -- How many times we have tried this step. Compensation retries live here.
  attempt        INTEGER     NOT NULL DEFAULT 1,

  request        JSONB,
  response       JSONB,
  error          TEXT,
  -- PERMANENT / TRANSIENT / UNKNOWN, as reported by the participant.
  failure_class  TEXT,

  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ,
  duration_ms    INTEGER
);

CREATE INDEX saga_steps_saga_idx ON saga_steps (saga_id, seq);
