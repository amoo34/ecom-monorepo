-- ===========================================================================
-- inventory-service schema.  Database: inventory_db.  Owner: inventory-service.
--
-- inventory-service is the ONLY authority on what products exist, what they
-- cost, and how many are available. Every other service that wants to know
-- must ask over HTTP or learn from an event. Nobody joins to these tables.
-- ===========================================================================

CREATE TABLE products (
  sku          TEXT PRIMARY KEY,
  name         TEXT        NOT NULL,
  description  TEXT        NOT NULL DEFAULT '',
  price_cents  INTEGER     NOT NULL CHECK (price_cents >= 0),
  currency     TEXT        NOT NULL DEFAULT 'USD',
  active       BOOLEAN     NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ---------------------------------------------------------------------------
-- The stock ledger, and the invariant that must never be violated.
-- ---------------------------------------------------------------------------
--
-- Two numbers, not one:
--
--   quantity_on_hand    physically in the warehouse. Only changes when goods
--                       actually move: a delivery arrives, a parcel ships.
--   quantity_reserved   promised to orders that have not shipped yet. Changes
--                       constantly as sagas start, succeed and compensate.
--
-- Available stock is the difference. Modelling it as ONE number ("just
-- decrement on order") is the classic mistake: you then have no way to
-- distinguish "sold and shipped" from "held for an order that is about to be
-- cancelled", and compensation becomes guesswork.
--
-- CHECK (quantity_reserved <= quantity_on_hand) is the line that actually
-- prevents overselling. Not the application code -- this line. Application
-- logic runs on multiple processes racing each other; this constraint is
-- evaluated by one database inside one transaction and cannot be raced.
-- Application checks are an optimisation that produce nice error messages.
-- The constraint is the guarantee. Phase 12 proves it by attacking it.
CREATE TABLE inventory (
  sku                TEXT PRIMARY KEY REFERENCES products (sku),

  quantity_on_hand   INTEGER NOT NULL CHECK (quantity_on_hand   >= 0),
  quantity_reserved  INTEGER NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0),

  -- Convenience only. Derived, so it can never drift out of sync with the
  -- two columns above the way a hand-maintained cache would.
  quantity_available INTEGER GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved) STORED,

  -- Optimistic-concurrency counter. Phase 12 compares this approach against
  -- pessimistic SELECT ... FOR UPDATE locking.
  version            INTEGER NOT NULL DEFAULT 1,

  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT inventory_cannot_oversell CHECK (quantity_reserved <= quantity_on_hand)
);
