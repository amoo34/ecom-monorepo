import { getContext } from '@saga/observability';
import { NotFoundError, type Queryable, type Tx } from '@saga/shared';
import { assertTransition, type OrderStatus } from '../domain/order-state-machine.js';

export type CoordinationMode = 'NAIVE' | 'ORCHESTRATED' | 'CHOREOGRAPHED';

export interface OrderItem {
  id: string;
  sku: string;
  productName: string;
  unitPriceCents: number;
  quantity: number;
  lineTotalCents: number;
}

export interface Order {
  id: string;
  customerId: string;
  status: OrderStatus;
  totalCents: number;
  currency: string;
  coordinationMode: CoordinationMode;
  correlationId: string;
  sagaId: string | null;
  failureReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  items: OrderItem[];
}

export interface StatusHistoryEntry {
  fromStatus: OrderStatus | null;
  toStatus: OrderStatus;
  reason: string | null;
  actor: string;
  correlationId: string | null;
  requestId: string | null;
  occurredAt: string;
}

// --------------------------------------------------------------------------
// Writes
// --------------------------------------------------------------------------

export interface NewOrder {
  id: string;
  customerId: string;
  totalCents: number;
  currency: string;
  coordinationMode: CoordinationMode;
  correlationId: string;
  items: OrderItem[];
}

/**
 * Insert the order, its items, and the opening history row.
 *
 * Requires an open transaction rather than the pool, and that is the entire
 * point: these three writes are ONE fact. An order with no items, or an order
 * with no history row, is not a half-finished order -- it is corruption.
 * Postgres guarantees all-or-nothing here for free, because it is all one
 * database.
 *
 * Remember how easy this was. In two phases we will want exactly this
 * guarantee across four databases and discover we cannot have it.
 */
export async function insertOrder(tx: Tx, order: NewOrder): Promise<void> {
  await tx.query(
    `INSERT INTO orders
       (id, customer_id, status, total_cents, currency, coordination_mode, correlation_id)
     VALUES ($1, $2, 'PENDING', $3, $4, $5, $6)`,
    [order.id, order.customerId, order.totalCents, order.currency, order.coordinationMode, order.correlationId],
  );

  for (const item of order.items) {
    await tx.query(
      `INSERT INTO order_items
         (id, order_id, sku, product_name, unit_price_cents, quantity, line_total_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [item.id, order.id, item.sku, item.productName, item.unitPriceCents, item.quantity, item.lineTotalCents],
    );
  }

  await recordHistory(tx, {
    orderId: order.id,
    fromStatus: null,
    toStatus: 'PENDING',
    reason: 'order created',
    actor: 'order-service',
  });
}

/**
 * Move an order to a new status, atomically, with an audit trail.
 *
 * Three things happen here that are worth reading closely:
 *
 * 1. SELECT ... FOR UPDATE takes a row-level write lock. A concurrent
 *    transaction trying to transition the SAME order blocks at this line until
 *    we commit. Without it, two messages arriving together both read status
 *    'PAID', both decide their transition is legal, and both write -- one
 *    silently overwriting the other. That is a lost update, and it is the
 *    single most common concurrency bug in saga implementations.
 *
 * 2. The status check happens AFTER the lock, never before. Reading a value,
 *    then locking, then acting on the value you read before locking, is the
 *    same bug wearing a hat.
 *
 * 3. The UPDATE and the history INSERT are in the caller's transaction, so the
 *    order's status and the explanation of why it changed can never disagree.
 */
export async function transitionStatus(
  tx: Tx,
  args: {
    orderId: string;
    to: OrderStatus;
    reason: string;
    actor: string;
    /** Set when the saga takes ownership of this order. */
    sagaId?: string;
    failureReason?: string;
  },
): Promise<{ from: OrderStatus; to: OrderStatus }> {
  const { rows } = await tx.query<{ status: OrderStatus }>(
    `SELECT status FROM orders WHERE id = $1 FOR UPDATE`,
    [args.orderId],
  );

  const current = rows[0];
  if (!current) throw new NotFoundError('Order', args.orderId);

  // Throws InvalidStateTransitionError, which rolls the caller's transaction
  // back. An order that refuses an illegal move must not be left half-moved.
  assertTransition(current.status, args.to);

  await tx.query(
    `UPDATE orders
        SET status         = $2,
            saga_id        = COALESCE($3, saga_id),
            failure_reason = COALESCE($4, failure_reason),
            version        = version + 1,
            updated_at     = now()
      WHERE id = $1`,
    [args.orderId, args.to, args.sagaId ?? null, args.failureReason ?? null],
  );

  await recordHistory(tx, {
    orderId: args.orderId,
    fromStatus: current.status,
    toStatus: args.to,
    reason: args.reason,
    actor: args.actor,
  });

  return { from: current.status, to: args.to };
}

async function recordHistory(
  tx: Tx,
  entry: { orderId: string; fromStatus: OrderStatus | null; toStatus: OrderStatus; reason: string; actor: string },
): Promise<void> {
  const ctx = getContext();
  await tx.query(
    `INSERT INTO order_status_history
       (order_id, from_status, to_status, reason, actor, correlation_id, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      entry.orderId,
      entry.fromStatus,
      entry.toStatus,
      entry.reason,
      entry.actor,
      ctx?.correlationId ?? null,
      ctx?.requestId ?? null,
    ],
  );
}

// --------------------------------------------------------------------------
// Reads
// --------------------------------------------------------------------------

interface OrderRow {
  id: string;
  customer_id: string;
  status: OrderStatus;
  total_cents: number;
  currency: string;
  coordination_mode: CoordinationMode;
  correlation_id: string;
  saga_id: string | null;
  failure_reason: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface ItemRow {
  id: string;
  order_id: string;
  sku: string;
  product_name: string;
  unit_price_cents: number;
  quantity: number;
  line_total_cents: number;
}

export async function findOrderById(db: Queryable, orderId: string): Promise<Order | null> {
  const { rows } = await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const row = rows[0];
  if (!row) return null;

  const items = await db.query<ItemRow>(
    `SELECT * FROM order_items WHERE order_id = $1 ORDER BY sku`,
    [orderId],
  );

  return toOrder(row, items.rows);
}

export async function listOrders(
  db: Queryable,
  filter: { customerId?: string; status?: OrderStatus; limit: number },
): Promise<Order[]> {
  const { rows } = await db.query<OrderRow>(
    `SELECT * FROM orders
      WHERE ($1::text IS NULL OR customer_id = $1)
        AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC
      LIMIT $3`,
    [filter.customerId ?? null, filter.status ?? null, filter.limit],
  );
  if (rows.length === 0) return [];

  const items = await db.query<ItemRow>(
    `SELECT * FROM order_items WHERE order_id = ANY($1::text[]) ORDER BY sku`,
    [rows.map((r) => r.id)],
  );

  const byOrder = new Map<string, ItemRow[]>();
  for (const item of items.rows) {
    const list = byOrder.get(item.order_id) ?? [];
    list.push(item);
    byOrder.set(item.order_id, list);
  }

  return rows.map((row) => toOrder(row, byOrder.get(row.id) ?? []));
}

export async function getStatusHistory(db: Queryable, orderId: string): Promise<StatusHistoryEntry[]> {
  const { rows } = await db.query<{
    from_status: OrderStatus | null;
    to_status: OrderStatus;
    reason: string | null;
    actor: string;
    correlation_id: string | null;
    request_id: string | null;
    occurred_at: Date;
  }>(
    `SELECT from_status, to_status, reason, actor, correlation_id, request_id, occurred_at
       FROM order_status_history
      WHERE order_id = $1
      ORDER BY seq ASC`,
    [orderId],
  );

  return rows.map((r) => ({
    fromStatus: r.from_status,
    toStatus: r.to_status,
    reason: r.reason,
    actor: r.actor,
    correlationId: r.correlation_id,
    requestId: r.request_id,
    occurredAt: r.occurred_at.toISOString(),
  }));
}

function toOrder(row: OrderRow, items: ItemRow[]): Order {
  return {
    id: row.id,
    customerId: row.customer_id,
    status: row.status,
    totalCents: row.total_cents,
    currency: row.currency,
    coordinationMode: row.coordination_mode,
    correlationId: row.correlation_id,
    sagaId: row.saga_id,
    failureReason: row.failure_reason,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    items: items.map((i) => ({
      id: i.id,
      sku: i.sku,
      productName: i.product_name,
      unitPriceCents: i.unit_price_cents,
      quantity: i.quantity,
      lineTotalCents: i.line_total_cents,
    })),
  };
}
