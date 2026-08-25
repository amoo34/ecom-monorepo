/**
 * The event envelope: metadata that EVERY event carries, regardless of payload.
 *
 * ---------------------------------------------------------------------------
 * eventId vs correlationId -- the difference people conflate, and shouldn't
 * ---------------------------------------------------------------------------
 *
 * eventId identifies ONE EVENT INSTANCE. It is minted once, by the producer,
 * at the moment the fact is recorded, and it never changes again. When RabbitMQ
 * redelivers a message after a consumer crashed before ACK, the redelivered
 * message carries the SAME eventId -- that is precisely what makes
 * deduplication possible. eventId answers: "have I already processed this
 * exact event?"
 *
 * correlationId identifies a BUSINESS TRANSACTION. It is minted once at the
 * edge and then copied, unchanged, into every request and every event that
 * happens because of it. OrderCreated, InventoryReserved, PaymentFailed,
 * InventoryReleased and OrderCancelled all share one correlationId and each
 * has a distinct eventId. correlationId answers: "show me everything that
 * happened because this customer clicked Buy."
 *
 * A useful test: if you deduplicate on correlationId you will drop legitimate
 * events. If you search your logs by eventId you will see one event and learn
 * nothing about why it happened. They are not interchangeable.
 *
 * causationId is the third one: the eventId (or requestId) of the DIRECT
 * parent. correlationId flattens the story into a set; causationId preserves
 * the tree, so you can answer "what exactly triggered this refund?"
 */
export interface EventEnvelope<TType extends string = string, TPayload = unknown> {
  /** uuid. Unique per event instance. The dedupe key for idempotent consumers. */
  eventId: string;
  eventType: TType;
  /** Bumped when the payload shape changes incompatibly. Consumers may see old versions in flight. */
  eventVersion: number;
  /**
   * When the FACT occurred in the producer -- not when it was published, and
   * definitely not when it was consumed. Those three times can differ by
   * minutes when the outbox publisher is catching up after an outage.
   */
  occurredAt: string;
  correlationId: string;
  causationId?: string;
  sagaId?: string;
  /** Which service asserted this fact. Events are claims, and claims have owners. */
  producer: string;
  payload: TPayload;
}

/**
 * Every event name in the system, in one place.
 *
 * Events are named in the PAST TENSE, because an event is a statement of fact
 * about something that already happened and cannot be rejected. `ReserveInventory`
 * would be a command -- a request that may be refused. Commands are addressed to
 * one recipient; events are broadcast to whoever cares. Mixing the two up is how
 * "event-driven" architectures quietly turn into RPC with extra latency.
 *
 * Payload types arrive in Phase 6 alongside the RabbitMQ topology; the names are
 * listed now so the shape of the finished system is visible from the start.
 */
export const EVENT_TYPES = {
  OrderCreated: 'OrderCreated',
  OrderCancelled: 'OrderCancelled',
  OrderCompleted: 'OrderCompleted',
  InventoryReserved: 'InventoryReserved',
  InventoryReservationFailed: 'InventoryReservationFailed',
  InventoryReleased: 'InventoryReleased',
  PaymentAuthorized: 'PaymentAuthorized',
  PaymentFailed: 'PaymentFailed',
  PaymentRefunded: 'PaymentRefunded',
  ShipmentCreated: 'ShipmentCreated',
  ShipmentFailed: 'ShipmentFailed',
  ShipmentCancelled: 'ShipmentCancelled',
} as const;

export type EventType = (typeof EVENT_TYPES)[keyof typeof EVENT_TYPES];
