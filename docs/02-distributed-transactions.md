# 02 — Distributed Transactions, and why a database transaction cannot save you

> **Phases 2 and 3.** The naive chain, and the wreckage it leaves.

---

## 1. The problem

Placing an order must do four things:

```
create the order  →  reserve stock  →  charge the card  →  create a shipment
```

Either all four happen, or none of them do. A customer charged for goods that
never ship is not a degraded experience, it is theft. Stock held for an order
that was never paid for is money lost to phantom scarcity.

In one database this requirement has a one-line answer:

```sql
BEGIN;
  INSERT INTO orders ...;
  UPDATE inventory SET quantity_reserved = quantity_reserved + 1 ...;
  INSERT INTO payments ...;
  INSERT INTO shipments ...;
COMMIT;
```

Atomic, isolated, durable, and *free*. You did not write the rollback logic —
Postgres has it. You did not think about partial failure — it cannot occur.

---

## 2. The naive approach

Split into services, keep the shape of the code:

```ts
await reserveInventory(...);   // committed in inventory_db
await chargePayment(...);      // committed in payment_db
await createShipment(...);     // committed in shipping_db
```

This is [`naive-flow.ts`](../services/order-service/src/naive/naive-flow.ts),
and it is what almost everyone writes first. It is not a stupid mistake — it
*reads* like a transaction. The steps are in the right order, the error
handling appears present, and it works perfectly on the happy path.

Run it:

```bash
npm run lab -- scenario success
```

```
order COMPLETED · payment CAPTURED · shipment CREATED · stock 50 → 49
```

Flawless. It will stay flawless in development, in CI, and in the demo.

---

## 3. Why it fails

```bash
npm run lab -- scenario shipping-fails-naive
```

Real output from this codebase:

```
HTTP 500  NAIVE_FLOW_FAILED
  orderStatus: SHIPPING
  warning: Steps that already committed have NOT been undone.

order_db      SHIPPING     $1899.00     ← stranded mid-flow
inventory_db  SKU-LAPTOP=RESERVED       ← held for a dead order, forever
payment_db    CAPTURED     $1899.00     ← THE CUSTOMER IS OUT $1899
shipping_db   FAILED
refunds       0                         ← nobody refunded anything
```

### Why nothing rolled back

Look at what actually executed:

```
order_db      BEGIN … INSERT orders …            COMMIT   ← durable, visible
inventory_db  BEGIN … UPDATE inventory …         COMMIT   ← durable, visible
payment_db    BEGIN … INSERT payment …           COMMIT   ← MONEY MOVED
shipping_db   ✘ fails
```

Four transactions. Four write-ahead logs. Four independent commits, each
already finished and visible to the entire system by the time the fourth step
was even attempted.

`ROLLBACK` erases work that was **never committed**. That is why it is free and
automatic: until `COMMIT`, your changes exist only in your transaction, nobody
has read them, nothing depends on them, and the database can discard them.

Once `COMMIT` returns, that mechanism is gone. Permanently. There is no SQL
statement that reaches backwards across a network into another database's
committed history, and there never will be — the reservation has already been
read by other queries, and the payment has already been seen by a bank.

### The order could not even be marked FAILED

The most instructive line in the whole run:

```
ERROR: could not even mark the order FAILED -- it is stranded at SHIPPING.
       code: INVALID_STATE_TRANSITION
```

The state machine **correctly refused** `SHIPPING → FAILED`. `FAILED` from
`SHIPPING` would quietly assert "this order ended, nothing outstanding" — while
$1899 of the customer's money sits in our account. The only honest transition
from `SHIPPING` is `CANCELLING`, and `CANCELLING` is a promise that somebody is
actively undoing things.

In naive mode there is no somebody. So the order sits at `SHIPPING` forever,
and that stranded state is the most truthful thing the system can say.

### Nobody is individually wrong

This is the part that makes distributed inconsistency hard to detect:

- order-service's database is internally consistent. Every invariant holds.
- inventory-service's is too. Its `CHECK` constraints all pass.
- payment-service's is too. It captured a payment it was asked to capture.

**The inconsistency exists only between them**, in a space no single service
can observe. That is why `npm run lab -- state <orderId>` needs six sets of
credentials to show it to you, and why in production that observer does not
exist at all unless you build it.

---

## 4. The concept

### Why not just use two-phase commit?

2PC genuinely does provide atomicity across databases. A coordinator asks every
participant to PREPARE, and only if all say yes does it tell them to COMMIT.

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant A as inventory_db
    participant B as payment_db
    C->>A: PREPARE
    C->>B: PREPARE
    A-->>C: ready
    B-->>C: ready
    Note over C: decision point
    C->>A: COMMIT
    C->>B: COMMIT
```

Three reasons it is rare outside a single datastore:

**It holds locks for the duration of the slowest participant.** Between PREPARE
and COMMIT every participant holds its locks. Add a slow payment provider and
you are holding inventory row locks for seconds, throttling every other order.

**Availability multiplies downward.** Every participant must be up
simultaneously. Four services at 99.9% give you 99.6% — and 2PC turns any one
participant's outage into a total outage.

**A coordinator crash blocks everyone.** If the coordinator dies after PREPARE
but before COMMIT, participants are stuck holding locks, unable to commit or
abort, because they cannot know what was decided. This is not a bug; it is a
proven property. 2PC is a *blocking* protocol.

And the fatal one for us: **the payment provider does not speak 2PC.** You
cannot ask Stripe to PREPARE a charge and hold it pending your coordinator's
decision. Real external systems commit when you call them.

### So: give up atomicity, on purpose

A Saga accepts that the system will pass through **visibly inconsistent
intermediate states**, and guarantees only that it converges to a consistent
*end* state — by running an explicit **compensating transaction** for every
step that already committed.

| | Rollback | Compensation |
| --- | --- | --- |
| Erases | uncommitted work | nothing — it commits *new* opposing work |
| Who saw the original | nobody | everybody |
| History after | as if it never happened | both facts permanently on record |
| Written by | the database | **you**, per step |
| Can it fail? | no | **yes** |
| Always possible? | yes | **no** |

---

## 5. How this project implements it

Both implementations coexist so they can be compared on live data:

```bash
npm run lab -- scenario shipping-fails-naive   # NAIVE  — the disaster
npm run lab -- scenario shipping-fails         # SAGA   — the fix
```

Same failure. Same SKU. Same amount. Different coordination:

| | NAIVE | ORCHESTRATED |
| --- | --- | --- |
| order | stranded at `SHIPPING` | `CANCELLED` |
| payment | **`CAPTURED` — still charged** | `REFUNDED` |
| stock | **`RESERVED` — held forever** | `RELEASED` |
| record of what happened | none | full saga step history |
| client response | 500 after the whole chain | 202 in ~100ms |

You can see both in `inventory_db` right now:

```sql
SELECT order_id, status FROM reservations WHERE sku='SKU-LAPTOP';
  ord_c932c256…  RESERVED   ← the naive order. nothing will ever release it.
  ord_a8008a53…  RELEASED   ← the saga compensated.
```

---

## 6. Failure scenarios

| Where it fails | Naive result | Cost |
| --- | --- | --- |
| Inventory (step 1) | order `PENDING`, nothing committed | none — nothing to undo |
| Payment (step 2) | stock held forever | phantom scarcity |
| Shipping (step 3) | **charged, stock held, order stranded** | money + stock + trust |
| Timeout on payment | *unknown* whether charged | worst of all — see [09-idempotency](09-idempotency.md) |

Note how the cost rises with how far the saga got. Failing early is cheap;
failing late is expensive. This is a general property, and it is the argument
for ordering saga steps **cheapest-to-undo first, hardest-to-undo last** — which
is exactly why `CREATE_SHIPMENT` runs last and notifications come after it.

---

## 7. Trade-offs

What you actually give up by choosing Saga over a distributed transaction:

- **Isolation.** Gone entirely. Other transactions can and will observe the
  intermediate states. Another customer can see stock held by an order that is
  about to be cancelled.
- **Atomicity as a guarantee.** Replaced by atomicity as an *outcome you work
  towards*, which can fail (see [06-compensation](06-compensation.md)).
- **Simplicity.** Every step now needs a hand-written inverse, and every inverse
  needs to be idempotent and retryable.

What you get: services that can be deployed, scaled and fail independently, and
a system that stays available when one participant is down.

---

## 8. When to use it

Saga is right when you have genuinely independent services, cross-service
operations, and a business that can tolerate brief inconsistency — which,
usually, it can. "Your order is being processed" is a normal thing for a
customer to see.

## 9. When NOT to use it

- **When intermediate states are unacceptable.** Two ledger accounts in a
  double-entry system must never be observably unbalanced. Keep them in one
  database and use a real transaction.
- **When compensation does not exist.** If a step cannot be undone and it is
  not the last step, a saga cannot help you.
- **When one database would do.** By far the most common answer. If these four
  concerns could live in one service, none of this complexity is necessary.

---

## Exercise

**1.** Run `scenario shipping-fails-naive`, then `npm run lab -- state <orderId>`.
Write down every row in every database that a human would have to fix by hand,
and the exact order they must be fixed in. That list is your compensation
design — you just derived Phase 5 yourself.

**2.** The naive flow charges the card *before* creating the shipment. Reorder
them so shipping happens first. Which failures get cheaper? Which get worse?
What business reason might force the original order anyway?

**3.** `POST /orders` in NAIVE mode holds the client's HTTP connection for the
whole chain. Suppose payment takes 8 seconds and the client times out at 5.
What does the customer see, what does the system believe, and how do they
differ? (This is Scenario 5, and it is why Phase 8 exists.)

**4.** Argue the other side: name a concrete change to this e-commerce system
that would make 2PC the *better* choice than a saga. What has to be true?
