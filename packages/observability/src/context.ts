import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * The ambient identity of "whatever we are currently doing".
 *
 * In a monolith you can debug by reading a stack trace. In a distributed
 * system the causal chain crosses process boundaries, so we have to carry the
 * identity explicitly -- over HTTP headers now, over message headers from
 * Phase 6 -- and re-establish it on the other side.
 *
 * The four ids mean genuinely different things. Getting this wrong is the
 * single most common reason distributed logs are useless:
 *
 *   requestId     One hop. A single HTTP request/response or a single message
 *                 delivery. If RabbitMQ redelivers the same event, the second
 *                 delivery is a NEW requestId.
 *
 *   correlationId The whole business story. Set once at the edge (API gateway)
 *                 and copied, never regenerated, into every downstream call and
 *                 every published event. "Show me everything that happened
 *                 because customer X clicked Buy" is a correlationId query.
 *
 *   causationId   The immediate parent. The id of the message/request that
 *                 directly caused this one. correlationId gives you the set;
 *                 causationId gives you the tree.
 *
 *   sagaId        Which saga instance this work belongs to. Usually 1:1 with an
 *                 order, but not always -- a retry of a failed saga could start
 *                 a new sagaId against the same orderId.
 */
export interface TraceContext {
  service: string;
  requestId?: string;
  correlationId?: string;
  causationId?: string;
  sagaId?: string;
  orderId?: string;
  eventId?: string;
  eventType?: string;
  [key: string]: string | undefined;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function runWithContext<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run({ ...ctx }, fn);
}

export function getContext(): TraceContext | undefined {
  return storage.getStore();
}

/**
 * Attach an id we only learned about mid-flight (e.g. the orderId, which does
 * not exist until after the INSERT). Mutates the current store so every
 * subsequent log line in this async chain picks it up automatically.
 */
export function enrichContext(fields: Partial<TraceContext>): void {
  const store = storage.getStore();
  if (!store) return;
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) store[key] = value as string;
  }
}

export function newTraceId(): string {
  return randomUUID();
}
