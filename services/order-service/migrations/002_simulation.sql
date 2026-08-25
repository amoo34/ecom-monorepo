-- The failure directive that this order should experience, carried on the row.
--
-- Phase 10 replaces this with a runtime switchboard. Storing it here now means
-- a saga running in the BACKGROUND -- long after the HTTP request that started
-- it has returned -- can still tell which failures it is supposed to produce.
--
-- Real systems store something structurally identical: the saga's input
-- payload. A saga that outlives its triggering request must persist everything
-- it needs to keep going, because there is no request context to fall back on.
ALTER TABLE orders ADD COLUMN simulate JSONB NOT NULL DEFAULT '{}'::jsonb;
