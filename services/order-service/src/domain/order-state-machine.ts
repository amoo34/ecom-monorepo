import { InvalidStateTransitionError } from '@saga/shared';

/**
 * ===========================================================================
 * The order lifecycle, written down.
 * ===========================================================================
 *
 * In a monolith you could get away with `order.status = 'PAID'` scattered
 * across the codebase, because one process owned the whole flow and a single
 * transaction made illegal intermediate states invisible.
 *
 * Here, FIVE different services will want to move this order, over an
 * unreliable network, in an order you do not control, sometimes twice, and
 * sometimes long after they should have. Without an explicit transition table:
 *
 *   - A late-arriving PaymentAuthorized would resurrect a CANCELLED order.
 *   - A duplicate InventoryReserved would move an already-PAID order backwards.
 *   - A compensation would "cancel" an order that had already COMPLETED.
 *
 * The state machine is the first and cheapest line of defence against every
 * one of those, and it works even before we have idempotency, because most
 * duplicate and out-of-order messages are ALSO illegal transitions.
 *
 * (It is not sufficient on its own. A duplicate that requests a LEGAL
 * transition still gets through -- that is what Phase 8's idempotency is for.)
 */

export const ORDER_STATUSES = [
  'PENDING',
  'INVENTORY_RESERVED',
  'PAYMENT_PROCESSING',
  'PAID',
  'SHIPPING',
  'COMPLETED',
  'CANCELLING',
  'CANCELLED',
  'FAILED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * The forward path is the happy path. Every branch off it heads toward
 * CANCELLING, which is the state that means "compensation is in progress".
 *
 *   PENDING ─→ INVENTORY_RESERVED ─→ PAYMENT_PROCESSING ─→ PAID ─→ SHIPPING ─→ COMPLETED
 *      │               │                      │             │         │
 *      │               └──────────────────────┴─────────────┴─────────┘
 *      │                                      │
 *      ↓                                      ↓
 *   CANCELLED                             CANCELLING ─→ CANCELLED
 *   (nothing to undo)                          │
 *                                              ↓
 *                                           FAILED
 *                                    (compensation itself failed --
 *                                     Scenario 10. A human is needed.)
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  // Nothing has been reserved or charged yet, so cancelling is free: there is
  // no compensation to run and therefore no CANCELLING phase to pass through.
  PENDING: ['INVENTORY_RESERVED', 'CANCELLED', 'FAILED'],

  // From here on, cancelling costs something. Inventory is held, so every
  // cancellation must go through CANCELLING to release it.
  INVENTORY_RESERVED: ['PAYMENT_PROCESSING', 'CANCELLING'],

  // The genuinely dangerous state. If we time out here we do NOT know whether
  // the customer's card was charged, so CANCELLING from PAYMENT_PROCESSING has
  // to handle an unknown payment outcome rather than assuming failure.
  PAYMENT_PROCESSING: ['PAID', 'CANCELLING'],

  PAID: ['SHIPPING', 'CANCELLING'],

  SHIPPING: ['COMPLETED', 'CANCELLING'],

  // Terminal. Deliberately so: once goods have shipped, "undoing" the order is
  // a RETURN -- a new business process with its own money movement and its own
  // saga -- not a rollback. A saga can only compensate steps it is still
  // responsible for. This is the point where "distributed transaction" stops
  // being a useful metaphor at all.
  COMPLETED: [],

  // Compensation in flight. Either it finishes (CANCELLED) or it gives up and
  // demands a human (FAILED).
  CANCELLING: ['CANCELLED', 'FAILED'],

  CANCELLED: [],

  // Terminal in normal operation, but an operator may re-drive compensation
  // after fixing whatever was broken. Recovery is an explicit, named path --
  // never an accident.
  FAILED: ['CANCELLING'],
};

export function isTerminal(status: OrderStatus): boolean {
  return ORDER_TRANSITIONS[status].length === 0;
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

/**
 * A no-op re-application of the CURRENT state.
 *
 * Worth naming separately from an illegal transition. When a duplicate message
 * asks us to move PAID -> PAID, that is not an error, it is a message we have
 * already handled: the correct response is a contented shrug, not a 409. This
 * distinction becomes load-bearing in Phase 8.
 */
export function isNoOpTransition(from: OrderStatus, to: OrderStatus): boolean {
  return from === to;
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidStateTransitionError('Order', from, to, ORDER_TRANSITIONS[from]);
  }
}

/** True once inventory is held, i.e. cancelling now requires compensation. */
export function requiresCompensation(status: OrderStatus): boolean {
  return (
    status === 'INVENTORY_RESERVED' ||
    status === 'PAYMENT_PROCESSING' ||
    status === 'PAID' ||
    status === 'SHIPPING'
  );
}
