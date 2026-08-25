import { Router } from 'express';
import { z } from 'zod';
import type { Logger } from '@saga/observability';
import { NotFoundError, parseOrThrow, type Db } from '@saga/shared';

const priceQuoteSchema = z.object({
  skus: z.array(z.string().min(1)).min(1).max(50),
});

interface ProductRow {
  sku: string;
  name: string;
  description: string;
  price_cents: number;
  currency: string;
  active: boolean;
}

interface StockRow {
  sku: string;
  quantity_on_hand: number;
  quantity_reserved: number;
  quantity_available: number;
  version: number;
  updated_at: Date;
}

export function catalogRouter(pool: Db, logger: Logger): Router {
  const router = Router();

  /** GET /products -- the catalogue, with current availability. */
  router.get('/products', async (_req, res) => {
    const { rows } = await pool.query<ProductRow & StockRow>(
      `SELECT p.sku, p.name, p.description, p.price_cents, p.currency, p.active,
              i.quantity_on_hand, i.quantity_reserved, i.quantity_available, i.version
         FROM products p
         JOIN inventory i ON i.sku = p.sku
        ORDER BY p.sku`,
    );

    // A JOIN -- and a legal one, because both tables live in inventory_db and
    // are owned by this service. The rule is not "no joins", it is "no joins
    // across an ownership boundary". Inside your own service, use your
    // database properly.
    res.json({
      products: rows.map((r) => ({
        sku: r.sku,
        name: r.name,
        description: r.description,
        unitPriceCents: r.price_cents,
        currency: r.currency,
        active: r.active,
        stock: {
          onHand: r.quantity_on_hand,
          reserved: r.quantity_reserved,
          available: r.quantity_available,
        },
      })),
    });
  });

  /** GET /products/:sku */
  router.get('/products/:sku', async (req, res) => {
    const sku = req.params.sku!;
    const { rows } = await pool.query<ProductRow>(`SELECT * FROM products WHERE sku = $1`, [sku]);
    const product = rows[0];
    if (!product) throw new NotFoundError('Product', sku);
    res.json({
      product: {
        sku: product.sku,
        name: product.name,
        description: product.description,
        unitPriceCents: product.price_cents,
        currency: product.currency,
        active: product.active,
      },
    });
  });

  /** GET /inventory/:sku -- the stock ledger for one SKU. */
  router.get('/inventory/:sku', async (req, res) => {
    const sku = req.params.sku!;
    const { rows } = await pool.query<StockRow>(`SELECT * FROM inventory WHERE sku = $1`, [sku]);
    const stock = rows[0];
    if (!stock) throw new NotFoundError('Inventory record', sku);
    res.json({
      sku: stock.sku,
      onHand: stock.quantity_on_hand,
      reserved: stock.quantity_reserved,
      available: stock.quantity_available,
      version: stock.version,
      updatedAt: stock.updated_at.toISOString(),
    });
  });

  /** GET /inventory -- the whole ledger. Handy for watching a saga move numbers. */
  router.get('/inventory', async (_req, res) => {
    const { rows } = await pool.query<StockRow>(`SELECT * FROM inventory ORDER BY sku`);
    res.json({
      inventory: rows.map((r) => ({
        sku: r.sku,
        onHand: r.quantity_on_hand,
        reserved: r.quantity_reserved,
        available: r.quantity_available,
        version: r.version,
      })),
    });
  });

  /**
   * POST /catalog/price-quote  { skus: [...] }
   *
   * The read that order-service makes before creating an order, because it
   * does not own prices and cannot look them up itself.
   *
   * Note the shape of the response: unknown SKUs come back in their own list
   * rather than as a 404. The caller asked about several things; answering
   * "one of those does not exist" with a single status code would force it to
   * ask again one at a time. Designing service APIs for the CALLER'S batch is
   * a small thing that saves a lot of chattiness later.
   *
   * Note also what this response IS: a snapshot, already stale by the time it
   * reaches the caller. It reserves nothing and promises nothing. A price
   * quote is not a lock.
   */
  router.post('/catalog/price-quote', async (req, res) => {
    const { skus } = parseOrThrow(priceQuoteSchema, req.body, 'price-quote request');
    const unique = [...new Set(skus)];

    const { rows } = await pool.query<ProductRow>(
      `SELECT * FROM products WHERE sku = ANY($1::text[]) AND active = true`,
      [unique],
    );

    const found = new Set(rows.map((r) => r.sku));
    const unknownSkus = unique.filter((sku) => !found.has(sku));

    if (unknownSkus.length > 0) {
      logger.warn({ unknownSkus }, 'price quote requested for unknown SKUs');
    }

    res.json({
      prices: rows.map((r) => ({
        sku: r.sku,
        productName: r.name,
        unitPriceCents: r.price_cents,
        currency: r.currency,
      })),
      unknownSkus,
      quotedAt: new Date().toISOString(),
    });
  });

  return router;
}
