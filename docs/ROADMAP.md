# Roadmap — 15 phases

Each phase is built, run and verified before the next one starts. Nothing is
generated ahead.

The order is not arbitrary: **every pattern arrives only after the failure it
fixes has been demonstrated on real data.** You will see the double charge
before idempotency, the lost event before the outbox, the oversell before row
locking, and the stranded payment before compensation.

---

## Where the flow is going

The business flow never changes across all 15 phases:

```
Create Order  →  Reserve Inventory  →  Charge Payment  →  Create Shipment  →  Complete
```

What changes is **who drives it** and **what happens when a step fails**:

| Phase | Driven by | On failure |
| --- | --- | --- |
| 1 | nobody — order stops at `PENDING` | n/a |
| 2 | order-service, synchronous HTTP chain | **nothing. the mess stays.** |
| 4–5 | saga-orchestrator, explicit steps | compensate in reverse |
| 11 | no one — services react to events | compensate via events |

---

## Phase 1 — Basic microservices ✅ done

Six services, six Postgres **processes**, enforced isolation.

- `order-service` + order state machine with an explicit transition table
- `inventory-service` owning the catalogue and stock ledger
- `payment-service`, `shipping-service`, `notification-service` — schemas only
- `api-gateway` (owns no data) + control panel at `:3000`
- `packages/shared` — pools, hand-written transactions, migration runner
- `packages/observability` — trace context (requestId / correlationId / causationId / sagaId)
- `tools/lab` — the operator CLI that can read all six databases

**Outcome:** `POST /orders` writes to `order_db` and nothing else. The order sits
in `PENDING` forever. Nothing reserves, charges or ships.

---

## Phase 2 — The naive distributed transaction

Make the flow actually work — badly, on purpose.

- inventory: `reservations` table, `POST /reservations` (reserve / release / confirm)
- payment: a **fake payment provider** with deterministic outcomes, `POST /payments/authorize`, `/capture`
- shipping: `POST /shipments`
- order-service: a synchronous chain calling all three in order

**No compensation. No rollback. Deliberately.** The happy path reaches
`COMPLETED` and looks completely fine, which is what makes this dangerous.

---

## Phase 3 — Demonstrate the inconsistency

Break shipping and look at the wreckage.

- `docs/02-distributed-transactions.md` — *Why a normal database transaction cannot solve this*
- Two-phase commit: what it actually does, and why it is almost never the answer
- The lab CLI shows the four databases disagreeing

**Outcome:** order `PAID`, inventory reserved, **customer charged**, no shipment,
and no code path anywhere that can undo it.

---

## Phase 4 — Saga orchestration

- `saga-orchestrator` service + `saga_db`
- `saga_instances`, `saga_steps` — saga state is persisted, not held in memory
- Explicit step definitions with a defined order
- `GET /sagas/:id` returning the full step history
- `coordinationMode: ORCHESTRATED` on `POST /orders`

---

## Phase 5 — Compensation

- A compensating action for every step that can commit:
  `Reserve → Release`, `Capture → Refund`, `CreateShipment → CancelShipment`
- Compensation runs in **reverse order**
- Order lifecycle `… → CANCELLING → CANCELLED`
- **Scenario 10:** compensation itself fails → retryable compensation state,
  escalation to `FAILED`. Not hidden.

---

## Phase 6 — RabbitMQ

- Exchanges, queues, routing keys, dead-letter exchanges — documented in full
- Typed event contracts in `packages/events`
- Consumers with **manual ack**, publishers with confirms
- Trace context travels in message headers

---

## Phase 7 — Transactional Outbox

- First: demonstrate the **dual-write problem** — DB commits, broker publish fails
- `outbox_events` in each service, written *inside* the business transaction
- A background publisher that reads the outbox and publishes
- **Scenario 7:** stop RabbitMQ mid-flow, prove nothing is lost

---

## Phase 8 — Idempotency

- First: demonstrate a **double charge** and a **duplicate email**
- `Idempotency-Key` on commands + the unique constraint that enforces it
- `processed_events` inbox table for idempotent consumers
- **Scenarios 6 and 8** — duplicate delivery, crash-after-commit-before-ack
- Producer idempotency vs consumer idempotency, and why at-least-once is the
  only delivery guarantee worth designing for

---

## Phase 9 — Retries + Dead Letter Queues

- Retry policies: immediate, fixed delay, exponential backoff, backoff + jitter
- Routed by the `failureClass` already built in Phase 1 —
  `TRANSIENT` retries, `PERMANENT` compensates, `UNKNOWN` goes and asks
- Retry queues via TTL, then the DLQ
- DLQ inspection: why it failed, how many attempts, when, which saga

---

## Phase 10 — Failure injection

- Redis-backed switchboard, live-togglable without a restart
- `POST /admin/failures/payment` — `fail`, `timeout`, `succeed-but-lose-response`
- Duplicate-event injection, broker outages, slow responses
- Scenario runner in the lab CLI + failure toggles in the control panel

---

## Phase 11 — Saga choreography

The same business flow with **no orchestrator at all**. Services react to each
other's events; compensation propagates backwards as events.

Kept side by side with the orchestrated implementation — same API, same data,
`coordinationMode: CHOREOGRAPHED` — so they can be compared on live orders.

---

## Phase 12 — Concurrency

- First: demonstrate **overselling** without locking
- `SELECT ... FOR UPDATE`, row locks, and the `CHECK` constraint backstop
- Optimistic (version column) vs pessimistic locking
- **Scenario 9:** two customers, one item, simultaneous — exactly one wins

---

## Phase 13 — Observability

- OpenTelemetry spans across HTTP and AMQP hops
- Saga timeline view in the control panel
- Search by correlationId across every service

---

## Phase 14 — Testing

- **Unit:** state transitions, compensation logic, retry policy, idempotency
- **Integration:** real Postgres, real RabbitMQ, outbox, consumers
- **End-to-end:** `SUCCESSFUL_ORDER`, `PAYMENT_FAILURE`, `SHIPPING_FAILURE`,
  `DUPLICATE_EVENT`, `PAYMENT_TIMEOUT`, `COMPENSATION_FAILURE`

---

## Phase 15 — Production architecture review

- The full comparison: DB transaction vs orchestration vs choreography, across
  consistency, complexity, coupling, failure handling, debugging, scalability,
  observability and operational cost
- What this lab does that production should not, and vice versa
- When **not** to use a saga

---

# The correction this roadmap depends on

> "order → inventory → payment → ship, and if any fails it rolls back"

**It does not roll back. It cannot.** This is the single most important idea in
the project, so it is worth being precise about.

## Why there is no rollback

`ROLLBACK` erases work that was never committed. It is possible because, until
`COMMIT`, your changes exist only in your own transaction — nobody else has seen
them, no constraint depends on them, and the database can discard them and
pretend they never happened.

In the naive flow, each service commits **its own local transaction and
returns**:

```
order-service     BEGIN … INSERT order …            COMMIT   ← durable, visible, done
inventory-service BEGIN … UPDATE inventory …        COMMIT   ← durable, visible, done
payment-service   BEGIN … INSERT payment …          COMMIT   ← MONEY HAS MOVED
shipping-service  BEGIN … INSERT shipment …         ✘ fails
```

By the time shipping fails, the first three commits are **finished**. The
reservation is visible to every other order in the system. The payment is
visible to the customer's bank. There is no open transaction left to roll back,
and no SQL statement that reaches backwards across a network into another
database's committed history.

`ROLLBACK` is not a weaker version of undo. It is a *different mechanism
entirely*, and it stopped being available the moment `COMMIT` returned.

## What replaces it: compensation

A saga does not undo a step. It performs a **new, forward transaction that
semantically opposes it**:

| | Rollback | Compensation |
| --- | --- | --- |
| What it does | erases uncommitted work | commits *new* work that opposes the old |
| Who saw the original | nobody | everybody |
| History afterwards | as if it never happened | both events are permanently on record |
| Who writes it | the database | **you**, by hand, per step |
| Can it fail? | no | **yes** — Scenario 10 |
| Always possible? | yes | **no** |

The customer's bank statement is the clearest illustration. A refund is not the
charge disappearing. It is a *second line* on the statement. The money went out
and then came back, and both facts are true forever.

## And sometimes compensation does not exist

Three examples already in this codebase, deliberately:

- **A sent email** (`notification-service`) — there is no unsend. If a duplicate
  event sends "Your order is confirmed" twice, the customer has been told twice
  and that is simply now true.
- **A dispatched parcel** (`shipping-service`) — `CANCELLED` is only reachable
  while the box is still in the warehouse. After that, "undo" becomes intercept,
  or accept the loss, or raise a return authorisation. Different cost, different
  latency, different code.
- **A `COMPLETED` order** — terminal in the state machine, with no path out.
  Undoing a delivered order is a *return*: a new business process with its own
  money movement and its own saga. Not a rollback.

This is what people mean when they say compensating transactions are **business
logic, not infrastructure**. No framework can decide, for your company, what
undoing a dispatched parcel means.

## So where does the saga start?

**Phase 4**, not Phase 2. The order matters:

- **Phase 2** builds the naive chain — and it genuinely works on the happy path
- **Phase 3** breaks it and shows you the stranded payment with no way back
- **Phase 4** introduces the orchestrator and persisted saga state
- **Phase 5** adds compensation, which is the part that actually cleans up

Phases 2 and 3 exist so that when compensation arrives, you already know exactly
what it is compensating for — because you watched the money get stuck.
