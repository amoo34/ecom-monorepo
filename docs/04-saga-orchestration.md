# 04 — Saga Orchestration

> **Phase 4.** A central coordinator with persisted state drives the flow.

---

## 1. The problem

Phase 3 left us with a stranded payment and no way back. We need something that:

- knows which steps have completed,
- knows what undoes each one,
- **survives its own process dying halfway through**,
- and can be asked, later, what actually happened.

That last two are what separate a saga from a script with a `try/catch`.

---

## 2. The naive approach

Add compensation to the naive flow with nested try/catch:

```ts
await reserveInventory();
try {
  await chargePayment();
  try {
    await createShipment();
  } catch (e) { await refundPayment(); throw e; }
} catch (e) { await releaseInventory(); throw e; }
```

Correct-ish, and it survives about two more requirements before collapsing.

---

## 3. Why it fails

**It nests quadratically.** Five steps means five levels of nesting and five
duplicated compensation paths. Insert a step in the middle and you rewrite the
pyramid.

**The saga's position lives in the call stack.** This is the fatal one. If the
process is killed between `chargePayment()` and `createShipment()`, the stack
evaporates. Nothing anywhere records that a payment was captured and a
compensation is owed. The customer is charged, and **there is no artifact you
could even query to discover it**. You would find out from a support ticket.

**Nobody can answer "what happened?"** There is no history — only whatever your
log lines happened to capture.

**The client is held hostage.** The HTTP request stays open for the whole chain,
so the customer's browser waits on the warehouse, the bank and the courier.

---

## 4. The concept

**Orchestration**: one component owns the workflow. It calls each participant,
records the outcome, and on failure calls the compensating actions in reverse.

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant O as order-service
    participant S as saga-orchestrator
    participant I as inventory
    participant P as payment
    participant H as shipping

    Client->>O: POST /orders (ORCHESTRATED)
    O->>O: BEGIN … INSERT order … COMMIT
    O->>S: POST /sagas
    S->>S: INSERT saga_instance (STARTED)
    S-->>O: 202
    O-->>Client: 202 Accepted, status PENDING

    Note over S: the client is gone. the saga continues.

    S->>I: reserve
    I-->>S: ok
    S->>O: transition INVENTORY_RESERVED
    S->>P: charge
    P-->>S: CAPTURED
    S->>O: transition PAID
    S->>H: create shipment
    H--xS: ✘ carrier unavailable

    Note over S: COMPENSATING — walk backwards
    S->>O: transition CANCELLING
    S->>P: refund
    S->>I: release
    S->>O: transition CANCELLED
```

The critical property: **the saga is a row in a database, not a stack frame.**

---

## 5. How this project implements it

### Saga state is data, and data has an owner

`saga-orchestrator` is its own service with its own `saga_db`
([schema](../services/saga-orchestrator/migrations/001_init.sql)):

- **`saga_instances`** — one row per saga: state, `current_step`, the input
  payload, correlationId.
- **`saga_steps`** — every attempt at every step, `direction` = `FORWARD` or
  `COMPENSATION`, with timings and errors.

`payload` is persisted because **the triggering request is long gone** by the
time later steps run. A saga that outlives its request must carry everything it
needs.

### The definition: steps paired with their inverses

[`definition.ts`](../services/saga-orchestrator/src/saga/definition.ts) is the
whole pattern in one data structure:

| # | Step | Compensation | Order status after |
| --- | --- | --- | --- |
| 0 | `CREATE_ORDER` | *(none — see below)* | `PENDING` |
| 1 | `RESERVE_INVENTORY` | release the reservation | `INVENTORY_RESERVED` |
| 2 | `PAYMENT` | refund | `PAID` |
| 3 | `CREATE_SHIPMENT` | cancel the shipment | `SHIPPING` |
| 4 | `COMPLETE_ORDER` | *(none — nothing runs after it)* | `COMPLETED` |

### The executor persists before and after every step

[`executor.ts`](../services/saga-orchestrator/src/saga/executor.ts):

```ts
await repo.updateSagaState(pool, sagaId, { currentStep: index });  // BEFORE
const stepSeq = await repo.startStep(...);
try {
  const response = await step.execute(ctx);
  await repo.finishStep(pool, stepSeq, { status: 'SUCCESS', response });
} catch (err) {
  await repo.finishStep(pool, stepSeq, { status: 'FAILED', error, failureClass });
  await compensate(pool, { fromIndex: index - 1, ... });
}
```

Writing `currentStep` *before* running is not bookkeeping. If the process dies
mid-step, recovery must assume the step **may** have taken effect — an UNKNOWN
outcome at the saga level, and the reason every step must be idempotent.

### The orchestrator does not own the order

It cannot write to `order_db`. It calls
`POST /orders/:id/transition`, and **order-service can refuse**. The state
machine is enforced inside the service that owns the data, exactly as it would
be for any other caller.

> A coordinator coordinates. It does not reach into participants and mutate
> them.

### The saga runs detached

```ts
res.status(202).json({ saga: { id: sagaId, state: 'STARTED' } });
void runSaga({ ... }).catch(...);   // nothing awaits this
```

`202 Accepted`, not `201 Created` — the work has been *accepted*, not finished.
The status code tells the client the literal truth about an eventually
consistent system.

Measured on this codebase:

```
NAIVE         HTTP 201 in 0.557s   (client waits for the entire chain)
ORCHESTRATED  HTTP 202 in 0.098s   (saga continues in the background)
```

---

## 6. Failure scenarios

```bash
npm run lab -- scenario all
```

```
1 all-succeeds        order=COMPLETED  saga=COMPLETED    payment=CAPTURED  stock=CONFIRMED
2 inventory-fails     order=CANCELLED  saga=COMPENSATED  payment=none      stock=none
3 payment-fails       order=CANCELLED  saga=COMPENSATED  payment=FAILED    stock=RELEASED
4 shipping-fails      order=CANCELLED  saga=COMPENSATED  payment=REFUNDED  stock=RELEASED
10 refund-ALSO-fails  order=FAILED     saga=FAILED       payment=CAPTURED  stock=RELEASED
```

Read the last row carefully. It is the one that matters, and it gets its own
document: [06-compensation](06-compensation.md).

### "What happened?" is one request

```bash
curl localhost:3000/sagas/<orderId>
```

```
saga state: COMPENSATED   3 step(s) compensated
  → ✔ CREATE_ORDER
  → ✔ RESERVE_INVENTORY
  → ✔ PAYMENT
  → ✘ CREATE_SHIPMENT              Carrier unavailable
  ↩ ✔ COMPENSATE_PAYMENT
  ↩ ✔ COMPENSATE_RESERVE_INVENTORY
  ↩ · COMPENSATE_CREATE_ORDER
```

Forward steps and compensations interleaved in execution order. This view is
**the** practical argument for orchestration, and in Phase 11's choreography it
will not exist anywhere.

---

## 7. Trade-offs

| | Orchestration |
| --- | --- |
| ✅ | The whole workflow is readable in one file |
| ✅ | Saga state is queryable — `GET /sagas/:id` |
| ✅ | Compensation order is explicit and controlled |
| ✅ | Adding a step means editing one list |
| ⚠️ | The orchestrator knows about every participant — **central coupling** |
| ⚠️ | It is a new service to run, deploy and keep available |
| ⚠️ | Risk of becoming a god service that accretes business logic |

The coupling critique is real but often overstated. The orchestrator knows the
*sequence*; it does not know how inventory reserves stock or how payment talks
to its provider. What it centralises is exactly the thing that genuinely is
central: the workflow.

---

## 8. When to use it

- The workflow has real branching, or more than ~3 steps
- You need to answer "what happened to order X?" operationally
- Compensation order matters
- The process is a first-class business concept ("order fulfilment") worth
  having a name and an owner

## 9. When NOT to use it

- **Two steps, no branching.** The orchestrator is more machinery than the
  problem deserves.
- **When teams must not share a workflow definition.** Editing the orchestrator
  becomes a cross-team negotiation; choreography lets each team own its
  reactions.
- **Fan-out notifications.** "When an order ships, tell these six systems" is
  naturally an event broadcast, not an orchestrated sequence.

---

## Exercise

**1.** Kill the orchestrator mid-saga:
```bash
npm run lab -- scenario shipping-fails &
sleep 2 && kill $(ss -ltnp | grep :3006 | grep -oP 'pid=\K[0-9]+')
```
Then query `saga_db` directly. What state is the saga in? What does
`current_step` say? Write the recovery procedure — that is Phase 9.

**2.** Add a `VALIDATE_FRAUD` step between `RESERVE_INVENTORY` and `PAYMENT`.
How many files change? Compare with what the nested-try/catch version would
have required.

**3.** The order goes `PENDING → INVENTORY_RESERVED → PAID → CANCELLING →
CANCELLED`. A customer refreshing their order page sees `PAID` and then
`CANCELLED` seconds later. Is that acceptable? What would you show them
instead, and what does that imply about exposing saga state to users?

**4.** `CREATE_ORDER` has no compensation in the step list — the executor
performs the final transition instead. Read the comment explaining why, then
describe the specific bug that design prevents. (It was a real bug in this
codebase, caught by scenario 10.)
