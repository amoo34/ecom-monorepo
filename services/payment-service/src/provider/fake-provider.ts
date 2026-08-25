import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { Logger } from '@saga/observability';
import type { FailureSimulation } from '@saga/shared';

/**
 * A fake card processor with deterministic, requestable outcomes.
 *
 * Modelled on how real providers behave, because the awkward parts are the
 * point. In particular: this provider is a SEPARATE SYSTEM WITH ITS OWN
 * DURABLE STATE. When we call it, money moves in a ledger we do not own and
 * cannot roll back. That is what makes payment the hardest step in the saga --
 * every other participant's data is at least in a database we control.
 */

export type ProviderOutcome =
  | { kind: 'AUTHORIZED'; providerReference: string }
  | { kind: 'DECLINED'; reason: string };

/**
 * The provider's own books. In a real system this lives at Stripe. Here it is
 * a Map, but the crucial property is preserved: it is updated BEFORE we
 * respond, and it survives whatever happens to the response.
 *
 * `lookupByIdempotencyKey` is the escape hatch for UNKNOWN outcomes -- when a
 * caller times out and genuinely does not know whether money moved, this is
 * how they find out. Every real provider offers this, and Phase 8 will make
 * proper use of it.
 */
const providerLedger = new Map<string, { reference: string; amountCents: number; capturedAt: string }>();

export interface ChargeRequest {
  paymentId: string;
  orderId: string;
  amountCents: number;
  /** Sent to the provider so a retry can be recognised. Wired up properly in Phase 8. */
  idempotencyKey?: string;
  simulate: FailureSimulation;
  logger: Logger;
}

export async function charge(req: ChargeRequest): Promise<ProviderOutcome> {
  const mode = req.simulate.payment;

  // ---- deterministic decline ------------------------------------------
  // The card was refused. The provider ran, decided no, and told us so.
  // PERMANENT: retrying this exact charge produces the identical decline.
  if (mode === 'fail') {
    req.logger.warn({ orderId: req.orderId }, 'INJECTED: card declined');
    await sleep(80);
    return { kind: 'DECLINED', reason: 'card_declined (injected)' };
  }

  // ---- hang -------------------------------------------------------------
  // The provider never answers. The caller's AbortController fires and they
  // get a TimeoutError. Nothing was charged, but THE CALLER CANNOT KNOW THAT.
  if (mode === 'timeout') {
    req.logger.warn({ orderId: req.orderId }, 'INJECTED: provider hang - caller will time out');
    await sleep(30_000);
    return { kind: 'DECLINED', reason: 'unreachable' };
  }

  // ---- the nasty one ----------------------------------------------------
  // Charge the card, commit it to the provider's ledger, THEN destroy the
  // response. From the caller's side this is indistinguishable from `timeout`:
  // same AbortError, same 504, same UNKNOWN failure class.
  //
  // But the money moved.
  //
  // This single case is why "a timeout is not a failure" is not pedantry. Two
  // scenarios, identical observations, opposite correct actions:
  //   timeout        -> retrying is safe, no money moved
  //   lost_response  -> retrying charges the customer TWICE
  //
  // Nothing at the caller can distinguish them. The only way out is to ask the
  // provider what it did, using a key both sides agreed on in advance.
  if (mode === 'lost_response') {
    const reference = `ch_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
    providerLedger.set(req.idempotencyKey ?? req.paymentId, {
      reference,
      amountCents: req.amountCents,
      capturedAt: new Date().toISOString(),
    });
    req.logger.error(
      { orderId: req.orderId, providerReference: reference, amountCents: req.amountCents },
      'INJECTED: MONEY MOVED, then the response was lost. Caller will see a timeout.',
    );
    await sleep(30_000);
    return { kind: 'DECLINED', reason: 'unreachable' };
  }

  // ---- success ----------------------------------------------------------
  await sleep(120);
  const reference = `ch_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  providerLedger.set(req.idempotencyKey ?? req.paymentId, {
    reference,
    amountCents: req.amountCents,
    capturedAt: new Date().toISOString(),
  });
  return { kind: 'AUTHORIZED', providerReference: reference };
}

export interface RefundResult {
  kind: 'REFUNDED' | 'REFUND_FAILED';
  providerReference?: string;
  reason?: string;
}

/**
 * Refund -- the compensating action.
 *
 * It can fail, and this is not a contrived edge case. Real refunds fail when
 * the provider is down, when the original charge is too old, when the card has
 * been cancelled, or when the merchant account has insufficient balance.
 *
 * When a refund fails you are in the worst position in the whole system: the
 * customer has been charged, the order is cancelled, and the compensating
 * action that was supposed to make that right has itself failed. There is no
 * further compensation available. All you can do is retry, and eventually
 * involve a human. That is Scenario 10.
 */
export async function refund(args: {
  providerReference: string;
  amountCents: number;
  simulate: FailureSimulation;
  logger: Logger;
}): Promise<RefundResult> {
  await sleep(90);

  if (args.simulate.refund === 'fail') {
    args.logger.error(
      { providerReference: args.providerReference },
      'INJECTED: REFUND FAILED - the customer is still charged and compensation is stuck',
    );
    return { kind: 'REFUND_FAILED', reason: 'provider_error: refund rejected (injected)' };
  }

  return { kind: 'REFUNDED', providerReference: `re_${randomUUID().replace(/-/g, '').slice(0, 18)}` };
}

/**
 * "Did you actually charge this?"
 *
 * The lookup that resolves an UNKNOWN outcome. Unused until Phase 8, but it
 * exists now so the shape of the solution is visible while we are still
 * looking at the problem.
 */
export function lookupByIdempotencyKey(key: string) {
  return providerLedger.get(key) ?? null;
}
