import type { Logger } from '@saga/observability';
import { encodeSimulation, envString, serviceRequest, type FailureSimulation } from '@saga/shared';

/**
 * Typed clients for the other participants in the flow.
 *
 * Every call here is a distributed-transaction boundary. Between the moment
 * one of these returns and the moment the next one is called, the system is in
 * a state that no single database can describe.
 */

const INVENTORY = envString('INVENTORY_SERVICE_URL', 'http://localhost:3002');
const PAYMENT = envString('PAYMENT_SERVICE_URL', 'http://localhost:3003');
const SHIPPING = envString('SHIPPING_SERVICE_URL', 'http://localhost:3004');
const NOTIFICATION = envString('NOTIFICATION_SERVICE_URL', 'http://localhost:3005');

export interface ParticipantContext {
  simulate: FailureSimulation;
  sagaId?: string;
  logger: Logger;
}

// --------------------------------------------------------------- inventory
export async function reserveInventory(
  args: { orderId: string; items: Array<{ sku: string; quantity: number }> },
  ctx: ParticipantContext,
) {
  return serviceRequest<{ reservations: Array<{ id: string; sku: string; quantity: number }> }>({
    method: 'POST',
    url: `${INVENTORY}/reservations`,
    body: { orderId: args.orderId, items: args.items, sagaId: ctx.sagaId },
    headers: encodeSimulation(ctx.simulate),
    target: 'inventory-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

/** COMPENSATION for reserveInventory. */
export async function releaseInventory(args: { orderId: string; reason: string }, ctx: ParticipantContext) {
  return serviceRequest<{ released: number; alreadyReleased: number }>({
    method: 'POST',
    url: `${INVENTORY}/reservations/release`,
    body: args,
    headers: encodeSimulation(ctx.simulate),
    target: 'inventory-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

export async function confirmInventory(args: { orderId: string }, ctx: ParticipantContext) {
  return serviceRequest<{ confirmed: number }>({
    method: 'POST',
    url: `${INVENTORY}/reservations/confirm`,
    body: args,
    target: 'inventory-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

// ----------------------------------------------------------------- payment
export async function chargePayment(
  args: { orderId: string; customerId: string; amountCents: number },
  ctx: ParticipantContext,
) {
  return serviceRequest<{ payment: { id: string; status: string; providerReference: string } }>({
    method: 'POST',
    url: `${PAYMENT}/payments`,
    body: { ...args, sagaId: ctx.sagaId },
    headers: encodeSimulation(ctx.simulate),
    target: 'payment-service',
    // Deliberately short. Real card authorisation can take many seconds, and a
    // 2s deadline is exactly how you manufacture an UNKNOWN outcome. That is
    // the point: we want to reach that state on demand, not wait for luck.
    timeoutMs: 2_000,
    logger: ctx.logger,
  });
}

/** COMPENSATION for chargePayment. */
export async function refundPayment(args: { orderId: string; reason: string }, ctx: ParticipantContext) {
  return serviceRequest<{ refunded: boolean; refundId?: string }>({
    method: 'POST',
    url: `${PAYMENT}/payments/refund`,
    body: args,
    headers: encodeSimulation(ctx.simulate),
    target: 'payment-service',
    timeoutMs: 5_000,
    logger: ctx.logger,
  });
}

// ---------------------------------------------------------------- shipping
export async function createShipment(
  args: { orderId: string; customerId: string; destination?: string },
  ctx: ParticipantContext,
) {
  return serviceRequest<{ shipment: { id: string; status: string; trackingNumber: string } }>({
    method: 'POST',
    url: `${SHIPPING}/shipments`,
    body: { ...args, sagaId: ctx.sagaId },
    headers: encodeSimulation(ctx.simulate),
    target: 'shipping-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

/** COMPENSATION for createShipment. */
export async function cancelShipment(args: { orderId: string; reason: string }, ctx: ParticipantContext) {
  return serviceRequest<{ cancelled: number }>({
    method: 'POST',
    url: `${SHIPPING}/shipments/cancel`,
    body: args,
    target: 'shipping-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}

// ------------------------------------------------------------ notification
export async function notify(
  args: { orderId: string; kind: string; recipient?: string },
  ctx: ParticipantContext,
) {
  return serviceRequest<{ sent: number }>({
    method: 'POST',
    url: `${NOTIFICATION}/notifications`,
    body: { ...args, sagaId: ctx.sagaId },
    headers: encodeSimulation(ctx.simulate),
    target: 'notification-service',
    timeoutMs: 3_000,
    logger: ctx.logger,
  });
}
