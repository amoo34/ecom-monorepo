-- Seed catalogue. Idempotent, so re-running migrations is always safe.
--
-- The stock levels are chosen to make specific failure scenarios reachable
-- without editing any data by hand:
--
--   SKU-KEYBOARD   plenty in stock  -> the happy path
--   SKU-MONITOR    plenty in stock  -> multi-item orders
--   SKU-LAPTOP     expensive        -> payment failures worth compensating
--   SKU-LASTONE    exactly 1 unit   -> Scenario 9: two customers, one item.
--                                      Two concurrent orders MUST NOT both win.
--   SKU-SOLDOUT    zero units       -> Scenario 2: inventory fails immediately
--   SKU-CABLE      cheap filler

INSERT INTO products (sku, name, description, price_cents) VALUES
  ('SKU-KEYBOARD', 'Mechanical Keyboard', 'Tactile switches, too loud for an office', 12900),
  ('SKU-MONITOR',  '27" 4K Monitor',      'Colour-accurate panel',                    39900),
  ('SKU-LAPTOP',   'Developer Laptop',    '32GB RAM, the expensive one',             189900),
  ('SKU-LASTONE',  'Limited Edition Mug', 'There is exactly one of these',              1500),
  ('SKU-SOLDOUT',  'Out Of Stock Widget', 'Permanently unavailable, on purpose',        4900),
  ('SKU-CABLE',    'USB-C Cable',         'Two metres',                                  999)
ON CONFLICT (sku) DO NOTHING;

INSERT INTO inventory (sku, quantity_on_hand, quantity_reserved) VALUES
  ('SKU-KEYBOARD', 50, 0),
  ('SKU-MONITOR',  20, 0),
  ('SKU-LAPTOP',    5, 0),
  ('SKU-LASTONE',   1, 0),
  ('SKU-SOLDOUT',   0, 0),
  ('SKU-CABLE',   500, 0)
ON CONFLICT (sku) DO NOTHING;
