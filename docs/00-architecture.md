# 00 — Architecture

The decisions this project is built on, and the reasoning behind each one.

---

## 1. The system

```mermaid
graph TB
    Client([client / lab CLI])

    Client --> GW["api-gateway :3000<br/><i>no database</i>"]

    GW --> OS["order-service :3001"]
    GW --> IS["inventory-service :3002"]
    GW --> PS["payment-service :3003"]
    GW --> SS["shipping-service :3004"]
    GW --> NS["notification-service :3005"]
    GW -.Phase 4.-> SO["saga-orchestrator :3006"]

    OS --> ODB[("order_db :5433<br/>orders<br/>order_items<br/>order_status_history")]
    IS --> IDB[("inventory_db :5434<br/>products<br/>inventory")]
    PS --> PDB[("payment_db :5435<br/>payments<br/>refunds")]
    SS --> SDB[("shipping_db :5436<br/>shipments")]
    NS --> NDB[("notification_db :5437<br/>notifications")]
    SO -.-> SGDB[("saga_db :5438")]

    OS -->|"POST /catalog/price-quote<br/><i>the only cross-service call in Phase 1</i>"| IS

    style GW fill:#1f2937,color:#fff
    style SO stroke-dasharray: 5 5
    style SGDB stroke-dasharray: 5 5
```

Six databases. Six Postgres **processes**, not six schemas. No connection string
in the system reaches two of them.

---

## 2. Service boundaries, and why they fall where they do

A service boundary is a **data ownership** boundary. The useful question is never
"what code is related?" but "what data must change together under one lock?".
Anything that must be transactionally consistent belongs on one side of a line;
anything that can be eventually consistent may be split.

| Service | Owns (nobody else may touch) | Why it is separate |
| --- | --- | --- |
| **order** | orders, items, status history | The customer's intent and the order lifecycle. Changes for business reasons (new order states, new fulfilment rules) that have nothing to do with warehouse or payment logic. |
| **inventory** | products, stock levels, reservations | The only service that may adjust stock. Concentrating every write behind one owner is what makes the anti-overselling invariant enforceable at all — a constraint cannot protect a number that four services update independently. |
| **payment** | payments, refunds | Different compliance regime (PCI), different failure modes, different retry semantics, and the one place where a bug costs real money. Also the service most likely to be replaced wholesale when the provider changes. |
| **shipping** | shipments | Talks to external carriers. Slow, flaky, and subject to a hard physical deadline — once a parcel is handed over, no software can recall it. That asymmetry deserves its own boundary. |
| **notification** | sent notifications | Pure side effects on the outside world. Uniquely, its actions **cannot be compensated**: an email that has been read cannot be unsent. |
| **api-gateway** | *nothing* | Routing, and minting the correlationId at the edge. The moment a gateway owns data it becomes the hiding place where a distributed monolith grows. |
| **saga-orchestrator** *(Phase 4)* | saga instances, saga steps | Saga state is data, and data needs exactly one owner. |

### The test a boundary has to pass

> If this service's database were unavailable for ten minutes, which *other*
> services would be unable to do their jobs?

The answer should be "they degrade, they do not corrupt". If service A goes down
and service B's data becomes *wrong* rather than merely *stale*, the boundary
between them is in the wrong place.

---

## 3. Why database-per-service (and what it costs)

**What it buys**

- **Independent deployment.** Inventory can add a column at 2pm on a Tuesday
  without a single other team being involved.
- **Independent failure.** payment_db falling over cannot take orders down.
- **Enforced encapsulation.** In a shared database, a service's tables are its
  public API whether it likes it or not — anyone can `SELECT` them, and within a
  year six services depend on a column you cannot rename. Separate databases make
  the API the *only* API.
- **Independent scaling and storage choice.** Different data, different access
  patterns, different tuning.

**What it costs — and this is the honest half**

- **No cross-service JOIN.** Every question spanning two services becomes a
  network call with a latency and failure budget.
- **No cross-service foreign key.** `order_items.sku` points at a product row
  Postgres cannot see. Referential integrity becomes application logic and is
  eventually consistent at best.
- **No cross-service transaction.** The one that matters. See below.
- **Duplicated data.** Order rows carry the product name and price they were
  quoted, because they cannot look them up later. That duplication has to be
  managed, and it will drift.
- **Operational multiplication.** Six databases to back up, monitor, migrate,
  patch and restore. Restoring one to a point in time leaves it inconsistent with
  the other five.

If you take one thing from this project: database-per-service is a **trade**. You
buy autonomy and pay in consistency. The Saga pattern is the instalment plan.

---

## 4. The first distributed-transaction problem

Phase 2 builds this, deliberately naively:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant O as order-service
    participant I as inventory-service
    participant P as payment-service
    participant S as shipping-service

    C->>O: POST /orders
    O->>O: BEGIN; INSERT order; COMMIT  ✅ committed in order_db
    O->>I: POST /reservations
    I->>I: BEGIN; UPDATE inventory; COMMIT  ✅ committed in inventory_db
    O->>P: POST /payments
    P->>P: BEGIN; INSERT payment; COMMIT  ✅ committed in payment_db
    O->>S: POST /shipments
    S--xO: ❌ 500 carrier unavailable
    Note over O,S: Now what?
```

Four local transactions, each perfectly ACID on its own. Three have committed and
are visible to the whole world. The fourth failed.

There is no `ROLLBACK` that reaches backwards across the first three. They are
finished. Committed data in `payment_db` is not a tentative state waiting for
permission — the money moved, and another transaction has probably already read
that row.

The wreckage:

| Service | State | Reality |
| --- | --- | --- |
| order | `PENDING` | order-service thinks nothing happened |
| inventory | reserved | stock is held for an order that will never ship |
| payment | `CAPTURED` | **the customer has been charged** |
| shipping | nothing | no shipment exists |

Nobody is *wrong* individually. Every service's database is internally
consistent and every invariant it owns still holds. The inconsistency exists
only **between** them, in a space no single service can observe — which is
exactly why `npm run lab -- state <orderId>` needs six sets of credentials to
show it to you.

The three available responses:

1. **Two-phase commit.** Really does provide atomicity here. Also requires every
   participant to be simultaneously available, holds locks for the duration of
   the slowest one, and blocks every participant indefinitely if the coordinator
   dies between PREPARE and COMMIT. It couples availability to the *product* of
   all participants' uptimes, which is why it is rare outside a single datastore.
2. **Accept the inconsistency.** Occasionally, deliberately, this is right — but
   not when the discrepancy is a customer's money.
3. **Saga.** Give up atomicity on purpose. Accept that the system passes through
   visibly inconsistent intermediate states, and guarantee only that it converges
   to a consistent *end* state — by executing an explicit compensating
   transaction for every step that already committed.

Phases 4 onward build option 3, properly.

---

## 5. Decisions that deviate from the brief

Four changes, each for a reason.

### `saga-orchestrator` is its own service, not a module inside order-service

Embedding the orchestrator in order-service blurs the very distinction Phase 11
exists to teach. If the orchestrator lives inside a participant, "the order
service decided to refund the payment" and "the coordinator decided to refund the
payment" become the same sentence, and the contrast with choreography collapses.

A separate service with its own `saga_db` makes saga state visibly *owned*, makes
`GET /sagas/:id` obviously not an order endpoint, and lets you kill the
orchestrator mid-saga to see what recovery actually requires.

*Cost:* one more process and one more network hop. Worth it here; in production
an orchestrator library inside one service is a perfectly reasonable choice.

### All three coordination strategies coexist behind one API

`POST /orders` takes a `coordinationMode` of `NAIVE`, `ORCHESTRATED`, or
`CHOREOGRAPHED`, stored on the order row. The same request, the same data, three
coordination strategies, comparable side by side on live orders instead of across
two git branches. The brief asked for orchestration and choreography to coexist;
this extends that to the naive version too, so Phase 3's broken behaviour stays
reproducible forever rather than becoming a historical artefact.

### No ORM, no query builder, no saga framework

Every ORM abstracts exactly the things being studied: `SELECT ... FOR UPDATE`,
isolation levels, transaction boundaries, connection affinity. Raw `pg` with
hand-written SQL keeps the lock visible on the line where it is taken.

### Services run on the host; only infrastructure is containerised

Faster restarts, trivial debugging, readable interleaved logs. The failure
scenarios that need a *service* killed can still be produced by stopping a
process — and the ones that need a *database* killed use
`docker compose stop inventory-db`, which is the more instructive half anyway.

---

## 6. Conventions

**Money** is always integer cents. Never a float. A refund that does not exactly
equal its charge is a silent leak.

**Ids** are prefixed (`ord_`, `pay_`, `res_`, `shp_`, `saga_`) so a log line
identifies itself. Event ids are bare UUIDs — pure identity, only ever compared
for equality.

**Trace context** travels on every hop:

| Field | Scope | Regenerated? |
| --- | --- | --- |
| `requestId` | one hop | always new |
| `correlationId` | the whole business transaction | **never** — minted at the edge, copied everywhere |
| `causationId` | the direct parent | new each hop |
| `sagaId` | one saga instance | minted when the saga starts |

**Errors** carry a failure class, not just a status:

| Class | Means | Correct response |
| --- | --- | --- |
| `PERMANENT` | retrying gives the identical failure | compensate |
| `TRANSIENT` | it definitely did not happen; conditions may improve | retry with backoff |
| `UNKNOWN` | it may or may not have happened | retry only if idempotent, otherwise **go and ask** |

`UNKNOWN` is why this project exists.
