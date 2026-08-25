# 01 — Microservices & Database-per-Service

> **Phase 1.** Six services exist, each owning its own database. Nothing
> coordinates them yet.

---

## 1. The problem

An e-commerce order touches four concerns: the order itself, stock, money, and
physical delivery. They change at different rates, fail in different ways, are
maintained by different people, and need different scaling.

In one codebase and one database, this is easy and you should probably do it.
The reason not to is rarely technical: it is that fifty engineers cannot deploy
one artefact without queuing behind each other, and one bad migration takes down
everything at once.

Splitting the code is the easy half. Splitting the **data** is where the
distributed-systems problems begin — and splitting the code without splitting the
data gives you every cost of distribution and none of the benefit.

---

## 2. The naive approach

Split the services. Share the database.

```mermaid
graph TB
    OS[order-service] --> DB[(shared_db)]
    IS[inventory-service] --> DB
    PS[payment-service] --> DB
    SS[shipping-service] --> DB
    style DB fill:#7f1d1d,color:#fff
```

It is enormously tempting, because everything still works. You keep JOINs. You
keep foreign keys. You keep `BEGIN ... COMMIT` across orders and inventory. All
the hard problems in this project simply do not arise.

---

## 3. Why it fails

Not immediately. That is what makes it dangerous — it fails in month eighteen.

**Every table becomes a public API.** order-service reads `inventory.quantity`
directly because it is right there. Now inventory-service cannot rename that
column, cannot change its meaning, cannot split the table. Its schema is frozen
by consumers it does not know it has. There is no compiler error, no failing
test, and no way to find them all.

**Deployment recouples.** A migration touching a shared table requires every
service that reads it to deploy in lockstep. You are back to coordinated releases
— now with network calls in the middle.

**Failure recouples.** One service's runaway query exhausts the connection pool
and all six services fall over together. You have bought distributed-system
complexity and kept monolith blast radius.

**Ownership dissolves.** Four services write `inventory.quantity`. Who enforces
that it never goes negative? Everyone, which means no one, and the invariant is
now four separate code paths that must all be correct forever.

The industry name for this is a **distributed monolith**: the operational cost of
microservices with the coupling of a monolith. It is strictly worse than either.

---

## 4. The concept

**Database-per-service.** Each service owns its data exclusively. Nobody else
reads it, nobody else writes it, ever. Access happens only through that service's
API or the events it publishes.

The word doing the work is *owns*. Not "has a schema in". Not "mostly uses". One
service is the sole authority on a set of facts, and that authority is what makes
it possible to enforce invariants over them at all.

In this project the rule is not a convention — the lab makes it physical:

```
$ npm run lab -- isolation

Experiment 2: can order-service query the products table?
  ✔ Rejected by Postgres: relation "products" does not exist

Experiment 3: can order-service log in to inventory's database?
  ✔ Rejected: password authentication failed for user "order_user"
```

Six Postgres processes on six ports with six credential sets. Not policy. Physics.

---

## 5. How this project implements it

**Ownership.** Every table in this system appears in exactly one database. Run
`npm run lab -- isolation` and read Experiment 1's output: no name appears twice.

**Credentials.** Each service has its own `.env` holding one `DATABASE_URL`. A
process cannot reach another service's data because it does not possess the
password, and the password is not a role on that server anyway.

**A boot-time assertion.** `assertOwnDatabase()` in
[`packages/shared/src/db.ts`](../packages/shared/src/db.ts) runs
`SELECT current_database()` at startup and refuses to run if the answer is not
the expected name. Config drift is the usual way this rule gets broken by
accident; this catches it in the first 50ms rather than in production.

**Migrations per service.** Each service owns `migrations/` and applies it at
boot. There is no global migrate step, because there is no global database.

**Cross-service reads go over HTTP.** order-service does not know product prices,
so `POST /orders` calls `POST /catalog/price-quote` on inventory-service. See
[`catalog-client.ts`](../services/order-service/src/clients/catalog-client.ts) —
where a monolith would have written a JOIN.

**Duplication where it belongs.** `order_items` stores `product_name` and
`unit_price_cents`, copied at order time and never refreshed. This is correct,
not lazy: an order must record what the customer was actually charged. If it
joined to a live catalogue, tonight's price change would silently rewrite last
month's invoices.

### What a Phase 1 order actually does

```mermaid
sequenceDiagram
    autonumber
    participant C as client
    participant G as api-gateway
    participant O as order-service
    participant I as inventory-service
    participant ODB as order_db

    C->>G: POST /orders {items}
    Note over G: mints correlationId<br/>(this is the edge)
    G->>O: POST /orders + x-correlation-id
    O->>I: POST /catalog/price-quote {skus}
    Note over O,I: a JOIN would have been microseconds<br/>and could not have failed
    I-->>O: prices (a snapshot, already stale)
    O->>ODB: BEGIN
    O->>ODB: INSERT orders
    O->>ODB: INSERT order_items
    O->>ODB: INSERT order_status_history
    O->>ODB: COMMIT
    O-->>G: 201 {status: PENDING}
    G-->>C: 201 {status: PENDING}
    Note over C: and then nothing happens, forever
```

Note where the transaction sits: **after** the network call, never around it.
Holding a database transaction open across a remote call means holding locks for
however long the remote takes to time out.

### Database state, before and after

Before — all tables empty except the seeded catalogue:

| database | rows |
| --- | --- |
| order_db | orders: 0 |
| inventory_db | products: 6, inventory: 6 (all `reserved = 0`) |
| payment_db | payments: 0 |
| shipping_db | shipments: 0 |
| notification_db | notifications: 0 |

After `npm run lab -- order create SKU-KEYBOARD:1 SKU-CABLE:2`:

| database | rows |
| --- | --- |
| order_db | orders: **1** (`PENDING`), items: **2**, history: **1** |
| inventory_db | products: 6, inventory: 6 — **`reserved` still 0** |
| payment_db | 0 |
| shipping_db | 0 |
| notification_db | 0 |

One database changed. Stock was quoted but not held, so somebody else can still
buy the last one. Nothing was charged. Nothing will ship. **The order is a
promise nobody has been told about.**

That gap is the entire subject of this project.

### The order state machine

Defined in
[`order-state-machine.ts`](../services/order-service/src/domain/order-state-machine.ts)
and enforced on every write.

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> INVENTORY_RESERVED
    PENDING --> CANCELLED: nothing to undo
    PENDING --> FAILED
    INVENTORY_RESERVED --> PAYMENT_PROCESSING
    INVENTORY_RESERVED --> CANCELLING
    PAYMENT_PROCESSING --> PAID
    PAYMENT_PROCESSING --> CANCELLING
    PAID --> SHIPPING
    PAID --> CANCELLING
    SHIPPING --> COMPLETED
    SHIPPING --> CANCELLING
    CANCELLING --> CANCELLED
    CANCELLING --> FAILED: compensation failed
    FAILED --> CANCELLING: operator re-drives
    COMPLETED --> [*]
    CANCELLED --> [*]
```

Why an explicit table matters more here than in a monolith: five services will
try to move this order, over an unreliable network, sometimes twice, sometimes
out of order, sometimes long after they should have. The transition table blocks
a late `PaymentAuthorized` from resurrecting a `CANCELLED` order — for free,
before we have written a line of idempotency code.

It is not sufficient. A duplicate requesting a *legal* transition still gets
through; that is Phase 8's problem.

Two design choices worth arguing with:

- **`PENDING → CANCELLED` is direct.** Nothing is reserved or charged yet, so
  there is nothing to compensate and no `CANCELLING` phase to pass through.
- **`COMPLETED` is terminal.** Once goods have shipped, undoing the order is a
  *return* — a new business process with its own money movement — not a rollback.
  A saga can only compensate steps it is still responsible for. This is precisely
  where the "distributed transaction" metaphor stops being useful.

Try it:

```bash
curl -X POST localhost:3000/orders/$ID/cancel      # PENDING → CANCELLED  ✅
curl -X POST localhost:3000/orders/$ID/cancel      # CANCELLED → CANCELLED ❌
# {"code":"INVALID_STATE_TRANSITION",
#  "message":"Order cannot move CANCELLED -> CANCELLED.
#             Allowed from CANCELLED: [none, terminal state]"}
```

### Trace context

One `correlationId`, minted at the gateway, carried through every hop:

```
[gateway]   --> POST /orders                 correlationId=e04b97cf… requestId=f8389ef5…
[order]     --> POST /orders                 correlationId=e04b97cf… requestId=83f4c6bb…
[inventory] --> POST /catalog/price-quote    correlationId=e04b97cf… requestId=0c0f0768…
[order]     order created in PENDING         correlationId=e04b97cf… orderId=ord_e9a08517…
[gateway]   <-- POST /orders 201 22.3ms      correlationId=e04b97cf…
```

One business transaction, three services, three distinct `requestId`s, one
shared `correlationId`. Building this in Phase 1 — before there is anything
complicated to trace — is the point. Retrofitting correlation ids onto a system
that is already misbehaving is miserable, and you will need them most on the day
you have least time to add them.

---

## 6. Failure scenarios visible already

Both of the following were run against this codebase; the responses are verbatim.

**Case A — the inventory _process_ is unreachable.**

```bash
curl -X POST localhost:3000/orders -d '{"customerId":"c1","items":[...]}'
```
```json
{"error": {"code": "SERVICE_UNAVAILABLE",
           "message": "Cannot reach inventory-service (POST .../catalog/price-quote)",
           "failureClass": "TRANSIENT"}}          // HTTP 503
```

No order is created, which is the correct outcome. But notice what just happened:
**order-service's availability is now bounded by inventory-service's.** A
synchronous call makes the caller no more available than the callee, and chains
multiply — four services at 99.9% each give you 99.6% together. This is the core
argument for asynchronous messaging, and the reason Phase 6 exists.

**Case B — inventory-service is up, but `inventory_db` is down.**

```bash
DOCKER_CONTEXT=default docker compose stop inventory-db
curl localhost:3002/health
```
```json
{"service":"inventory-service","status":"degraded",
 "database":{"reachable":false,"error":"connect ECONNREFUSED 127.0.0.1:5434"}}   // HTTP 503
```

The service reports itself unhealthy rather than pretending. A health check that
returns 200 while its database is unreachable makes the whole system lie to you
at exactly the wrong moment.

Now place an order in that state:

```json
{"error": {"code": "INTERNAL_ERROR",
           "message": "connect ECONNREFUSED 127.0.0.1:5434",
           "failureClass": "TRANSIENT",
           "details": {"target": "inventory-service", "status": 500,
                       "body": {"error": {"failureClass": "TRANSIENT", ...}}}}}  // HTTP 500
```

**Compare the two carefully — the difference is the lesson.**

Case A is 503; Case B is 500. To a caller reasoning about HTTP status codes, one
looks retryable and the other looks like a bug. Yet both are the same situation:
*the work definitely did not happen, and it might succeed later.*

The `failureClass` gets it right in both cases, and — this is the part worth
noticing — it **survives the hop**. inventory-service classified its own failure
`TRANSIENT`, and order-service adopted that verdict rather than re-deriving one
from the status code (see
[`httpClient.ts`](../packages/shared/src/httpClient.ts)). The remote knows
whether a declined card is worth retrying; the caller does not, and a status code
is far too coarse to carry that judgement.

Carrying a *semantic* failure classification across service boundaries, instead
of re-guessing from HTTP codes at every hop, is what makes the retry policy in
Phase 9 possible at all.

**A price changes between the quote and the commit.** Nothing prevents it. The
price quote is a snapshot with no lock behind it, and there is no shared
transaction to hold the read stable. We already lost *isolation* — quietly, in
Phase 1, on the easy read-only path. Phase 2 gives up *atomicity* too.

---

## 7. Trade-offs


| | Shared database | Database-per-service |
| --- | --- | --- |
| Cross-service query | JOIN, microseconds, cannot fail | API call, milliseconds, can fail or time out |
| Referential integrity | Postgres enforces it | application's job, eventually consistent |
| Multi-entity atomicity | `BEGIN ... COMMIT` | **does not exist** → Saga |
| Schema change | coordinated release | independent deploy |
| Blast radius | all services | one service |
| Read consistency | snapshot isolation | stale snapshots everywhere |
| Ops burden | one database | N databases, N backups, N restores |
| Testing | one fixture | orchestrate N services |

The honest summary: database-per-service makes **writes** much harder and
**reads** somewhat harder, in exchange for organisational and operational
independence. If you do not need that independence, you are paying for nothing.

---

## 8. When to use it

- Multiple teams need to deploy independently, and coordinated releases are
  already a real bottleneck.
- Services have genuinely different scaling or availability requirements.
- A compliance boundary makes data isolation mandatory (payments, health data).
- One domain's failures must not take down the others.
- The boundaries are actually known. Data is far harder to re-split than code.

## 9. When NOT to use it

- **A small team.** The coordination cost lands on people, and five engineers
  cannot afford six databases' worth of operations.
- **A new product.** Boundaries are guesses this early, and a wrong boundary is
  vastly more expensive to move once data lives on both sides. Start with a
  modular monolith and split along seams that have proven themselves.
- **Strongly-coupled data.** If two entities must be transactionally consistent
  — always, no exceptions, correctness depends on it — do not separate them. A
  Saga cannot give you that guarantee back, only an approximation of it.
- **When "eventually consistent" is unacceptable to the business.** Sagas make
  intermediate inconsistency *visible to users*. If nobody can accept an order
  that shows `PENDING` for eight seconds, the pattern is not for you.

The strongest version of this argument: most systems that adopt microservices do
not need them, and most that do would have been better served by adopting them
later. Distribution is a cost you pay for organisational scale, not a technical
improvement.

---

## Exercise

**1.** Create an order, then run `npm run lab -- state <orderId>`. Exactly one
database changed. Name every table in every other database that a monolith would
have written to inside the same transaction.

**2.** Stop inventory-service (`Ctrl-C` its process) and try to create an order.
Now stop `inventory-db` instead (`docker compose stop inventory-db`) and hit
`localhost:3002/health`. The two failures look different to the caller. Which one
would a naive health check have hidden, and what would that cost you at 3am?

**3.** Read
[`order-state-machine.ts`](../services/order-service/src/domain/order-state-machine.ts).
`PAID → CANCELLED` is not a legal transition, but `PAID → CANCELLING` is. Write
down, in plain English, everything that must happen between those two states —
which services, which databases, in which order, and what happens if step two of
your list fails.

**4.** Add a `SKU-EARBUDS` product with 3 units. Which files must change, which
service must be redeployed, and which other services need to know? Compare that
against the same change in a shared-database system.

**5.** In `order_items`, `sku` references a product in a database Postgres cannot
see. Describe a concrete sequence of events, using only this codebase, that
leaves an `order_items` row pointing at a SKU that no longer exists. Then decide:
whose job is it to notice, and what should happen?
