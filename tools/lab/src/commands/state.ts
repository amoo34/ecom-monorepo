import pg from 'pg';
import { c, DATABASES, heading, note, table } from '../util.js';

/**
 * The god's-eye view: every service's data for one order, side by side.
 *
 * No service can produce this report. order-service knows its order is PAID
 * but cannot see whether a shipment exists; payment-service knows it captured
 * money but cannot see that the order was cancelled. Only an outside observer
 * with six sets of credentials can see the whole picture -- and in production
 * that observer does not exist either, which is why distributed tracing and
 * saga state have to be built deliberately.
 *
 * From Phase 3 onward, this command is how you SEE inconsistency.
 */
export async function stateCommand(orderId?: string): Promise<void> {
  if (!orderId) {
    heading('Latest orders (order_db)');
    await withDb(DATABASES[0].url, async (client) => {
      const { rows } = await client.query(
        `SELECT id, status, customer_id, total_cents, coordination_mode, created_at
           FROM orders ORDER BY created_at DESC LIMIT 10`,
      );
      table(rows);
      note('\n  Pass an order id to see that order across every service:  npm run lab -- state ord_xxx');
    });
    return;
  }

  console.log(`\n${c.bold}Cross-service state for ${c.cyan}${orderId}${c.reset}`);
  console.log(`${c.dim}Assembled by querying six databases directly. No service can do this.${c.reset}`);

  // ---- order_db ----------------------------------------------------------
  await withDb(DATABASES[0].url, async (client) => {
    heading('order_db  (order-service)');
    const order = await client.query(
      `SELECT id, status, total_cents, coordination_mode, saga_id, failure_reason, version
         FROM orders WHERE id = $1`,
      [orderId],
    );
    table(order.rows);

    if (order.rows.length > 0) {
      console.log(`  ${c.dim}items:${c.reset}`);
      const items = await client.query(
        `SELECT sku, product_name, quantity, unit_price_cents, line_total_cents
           FROM order_items WHERE order_id = $1 ORDER BY sku`,
        [orderId],
      );
      table(items.rows);

      console.log(`  ${c.dim}status history (how it got here):${c.reset}`);
      const history = await client.query(
        `SELECT from_status, to_status, actor, reason, occurred_at
           FROM order_status_history WHERE order_id = $1 ORDER BY seq`,
        [orderId],
      );
      table(history.rows);
    }
  });

  // ---- inventory_db ------------------------------------------------------
  await withDb(DATABASES[1].url, async (client) => {
    heading('inventory_db  (inventory-service)');
    const hasReservations = await tableExists(client, 'reservations');
    if (!hasReservations) {
      note('no reservations table yet — it arrives in Phase 2');
    } else {
      const { rows } = await client.query(
        `SELECT id, sku, quantity, status, created_at FROM reservations WHERE order_id = $1`,
        [orderId],
      );
      table(rows);
    }
    console.log(`  ${c.dim}stock ledger:${c.reset}`);
    const stock = await client.query(
      `SELECT sku, quantity_on_hand, quantity_reserved, quantity_available FROM inventory ORDER BY sku`,
    );
    table(stock.rows);
  });

  // ---- payment_db --------------------------------------------------------
  await withDb(DATABASES[2].url, async (client) => {
    heading('payment_db  (payment-service)');
    const payments = await client.query(
      `SELECT id, status, amount_cents, provider_reference, failure_reason FROM payments WHERE order_id = $1`,
      [orderId],
    );
    table(payments.rows);
    const refunds = await client.query(
      `SELECT id, status, amount_cents, attempt_count, last_error FROM refunds WHERE order_id = $1`,
      [orderId],
    );
    if (refunds.rows.length > 0) {
      console.log(`  ${c.dim}refunds (compensating transactions):${c.reset}`);
      table(refunds.rows);
    }
  });

  // ---- shipping_db -------------------------------------------------------
  await withDb(DATABASES[3].url, async (client) => {
    heading('shipping_db  (shipping-service)');
    const { rows } = await client.query(
      `SELECT id, status, tracking_number, carrier, failure_reason FROM shipments WHERE order_id = $1`,
      [orderId],
    );
    table(rows);
  });

  // ---- notification_db ---------------------------------------------------
  await withDb(DATABASES[4].url, async (client) => {
    heading('notification_db  (notification-service)');
    const { rows } = await client.query(
      `SELECT id, kind, subject, status, source_event_id, sent_at FROM notifications WHERE order_id = $1
        ORDER BY sent_at`,
      [orderId],
    );
    table(rows);
    if (rows.length > 1) {
      const kinds = new Map<string, number>();
      for (const row of rows as Array<{ kind: string }>) kinds.set(row.kind, (kinds.get(row.kind) ?? 0) + 1);
      for (const [kind, count] of kinds) {
        if (count > 1) {
          console.log(
            `  ${c.red}⚠ ${count} × ${kind} for one order.${c.reset} ` +
              `${c.dim}The customer received that email ${count} times. It cannot be unsent.${c.reset}`,
          );
        }
      }
    }
  });

  console.log('');
}

async function withDb(url: string, fn: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    await fn(client);
  } catch (err) {
    console.log(`  ${c.red}✘ ${(err as Error).message}${c.reset}`);
  } finally {
    await client.end().catch(() => {});
  }
}

async function tableExists(client: pg.Client, name: string): Promise<boolean> {
  const { rows } = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = $1
     ) AS exists`,
    [name],
  );
  return rows[0]?.exists ?? false;
}
