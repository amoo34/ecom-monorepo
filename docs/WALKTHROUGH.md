# Walkthrough — run it, watch it, then read it

Start here if you have not looked at the code yet.

---

## 1. Run it

Three terminals. That is the whole setup.

### Terminal 1 — infrastructure

```bash
cd ~/Desktop/iNeuron/saga-ecommerce

docker context use default     # one-time: use the system daemon, not Docker Desktop
npm install                    # one-time
npm run infra:up               # 6 postgres + rabbitmq + redis
```

### Terminal 2 — the services (leave this running)

```bash
npm run dev
```

You will see nine colour-tagged processes start (7 services + 2 clients). **Keep this visible** — it is
the most useful window in the project. Every step of every saga logs here.

### Terminal 3 — your workbench

```bash
npm run lab -- health
```

```
✔ order_db           port 5433
✔ inventory_db       port 5434
...
✔ order-service          http://localhost:3001 → order_db
✔ saga-orchestrator      http://localhost:3006 → saga_db
system ok
```

### Browser — two clients

**<http://localhost:3008>** — the **storefront**. Shop, add to cart, check out.
This is how you actually *use* the system.

**<http://localhost:3007>** — the **control panel**. Saga steps, failure
injection, service health. This is how you *debug* it.

---

## 2. The four windows, and what each is for

| Window | Shows you | Cannot show you |
| --- | --- | --- |
| **Storefront** `:3008` | What a *customer* experiences | Anything internal — deliberately |
| **Control panel** `:3007` | What the services *say* over their APIs, live | Anything a service refuses to admit |
| **Terminal 2** (`npm run dev`) | Every HTTP call, every transaction, every step, in order | State — only events |
| **`npm run lab -- state`** | What is *actually in all six databases* | Live changes |

You need all three. The panel shows the story, the logs show the mechanism, the
CLI shows the truth.

---

## 3. Use case A — everything succeeds

```bash
npm run lab -- scenario success
```

Or in the panel: mode `ORCHESTRATED`, click **+ add** on a keyboard, **Place order**.

### What happens, in order

```
YOU
 │  POST /orders {items, coordinationMode: ORCHESTRATED}
 ▼
api-gateway :3000                       services/api-gateway/src/index.ts
 │  · mints correlationId  (this is the edge — nobody downstream replaces it)
 │  · looks up /orders in its routing table → order-service
 ▼
order-service :3001                     src/routes/orders.ts
 │
 │  ① it does not own prices, so it must ASK
 │     POST /catalog/price-quote ──────────────► inventory-service :3002
 │                                  prices ◄────  (a snapshot, NOT a lock)
 │
 │  ② ONE local transaction — real ACID, one database
 │     BEGIN
 │       INSERT orders (status PENDING)
 │       INSERT order_items
 │       INSERT order_status_history
 │     COMMIT
 │
 │  ③ hand off to the coordinator
 │     POST /sagas ──────────────────────────► saga-orchestrator :3006
 ▼
 202 Accepted  { status: "PENDING" }     ← YOU GET THIS IN ~100ms

     ══════ you are gone. the saga continues without you. ══════

saga-orchestrator :3006                 src/saga/executor.ts
 │
 │  INSERT saga_instances (STARTED)      ← saga state is a ROW, not a variable
 │
 ├─ step 0  CREATE_ORDER        ✔  (already done by order-service)
 │
 ├─ step 1  RESERVE_INVENTORY   ──► inventory-service
 │            BEGIN; UPDATE inventory SET quantity_reserved += 1;
 │                   INSERT reservations (RESERVED); COMMIT
 │          ──► order-service: transition to INVENTORY_RESERVED
 │
 ├─ step 2  PAYMENT             ──► payment-service
 │            BEGIN; INSERT payments (PENDING); COMMIT   ← intent recorded FIRST
 │            call the fake provider     ← MONEY MOVES. not transactional.
 │            BEGIN; UPDATE payments SET status=CAPTURED; COMMIT
 │          ──► order-service: transition to PAID
 │
 ├─ step 3  CREATE_SHIPMENT     ──► shipping-service
 │            BEGIN; INSERT shipments (CREATED); COMMIT
 │          ──► order-service: transition to SHIPPING
 │
 └─ step 4  COMPLETE_ORDER      ──► inventory: confirm (hold becomes real reduction)
                                ──► notification: send email  ← LAST, and irreversible
                                ──► order-service: transition to COMPLETED

  UPDATE saga_instances SET state = 'COMPLETED'
```

### Database state, before → after

| Database | Before | After |
| --- | --- | --- |
| `order_db` | — | order `COMPLETED`, 5 history rows |
| `inventory_db` | keyboard 50/0/50 | **49**/0/49, reservation `CONFIRMED` |
| `payment_db` | — | payment `CAPTURED $129.00` |
| `shipping_db` | — | shipment `CREATED` + tracking number |
| `notification_db` | — | 1 email `SENT` |
| `saga_db` | — | saga `COMPLETED`, 5 step rows |

**Six databases changed. There was never a single transaction.** Five separate
commits in five separate database servers, coordinated by application code.

---

## 4. Use case B — shipping fails, with the saga

```bash
npm run lab -- scenario shipping-fails
```

Steps 0–2 are identical. Then:

```
 ├─ step 3  CREATE_SHIPMENT  ──► shipping-service
 │                            ✘  "Carrier unavailable"
 │
 │  At this moment:  stock is HELD.  the card is CHARGED $1899.
 │                   three commits are durable in three databases.
 │                   THERE IS NO ROLLBACK. those transactions are finished.
 ▼
 UPDATE saga_instances SET state='COMPENSATING'
 ──► order-service: transition to CANCELLING     ← "we are actively undoing"

 walk BACKWARDS from the step before the one that failed:

 ↩ step 2  COMPENSATE_PAYMENT      ──► POST /payments/refund
 │                                     INSERT refunds (SUCCEEDED)
 │                                     payments row stays CAPTURED → REFUNDED
 │                                     ← two rows now. like a bank statement.
 │
 ↩ step 1  COMPENSATE_RESERVE_INVENTORY ──► POST /reservations/release
 │                                     UPDATE inventory SET reserved -= 1
 │                                     reservation → RELEASED
 │
 ↩ step 0  COMPENSATE_CREATE_ORDER  · skipped (the executor finalises instead)

 ──► order-service: transition to CANCELLED
 UPDATE saga_instances SET state='COMPENSATED'
```

Result:

```
order        CANCELLED
saga         COMPENSATED
payment      REFUNDED $1899.00
refund       SUCCEEDED $1899.00
reservation  SKU-LAPTOP=RELEASED
shipment     FAILED
```

### Why backwards?

Refund **then** release, never the other way round. If stock were released
first, another customer could buy the item during the gap — while we still hold
the first customer's money and no longer have the goods.

### The order status you should notice

`PENDING → INVENTORY_RESERVED → PAID → CANCELLING → CANCELLED`

`CANCELLING` is a real, observable state meaning *"somebody is actively giving
the money back right now."* It is not the same as `CANCELLED`, which is a
promise that nothing is owed.

---

## 5. Use case C — the same failure with NO saga

```bash
npm run lab -- scenario shipping-fails-naive
```

Identical failure. `coordinationMode: NAIVE`. Code:
[`naive-flow.ts`](../services/order-service/src/naive/naive-flow.ts).

```
order        SHIPPING          ← stranded. forever.
saga         none              ← nothing recorded what happened
payment      CAPTURED $1899    ← THE CUSTOMER IS OUT $1899
reservation  SKU-LAPTOP=RESERVED  ← held forever
shipment     FAILED
refunds      none              ← nobody refunded anything
```

And in Terminal 2:

```
ERROR  NAIVE FLOW FAILED at status SHIPPING -- and nothing will clean up after it
ERROR  could not even mark the order FAILED -- it is stranded at SHIPPING.
       code: INVALID_STATE_TRANSITION
```

The state machine **refused** `SHIPPING → FAILED`, because `FAILED` would
quietly claim "this order ended, nothing outstanding" while $1899 of the
customer's money sits in our account. The only honest move from `SHIPPING` is
`CANCELLING` — and in naive mode there is nobody to do the cancelling.

### Both are still in the database, side by side

```bash
PGPASSWORD=inventory_pass psql -h localhost -p 5434 -U inventory_user -d inventory_db \
  -c "SELECT order_id, status FROM reservations WHERE sku='SKU-LAPTOP';"
```

```
 ord_c932c256…  RESERVED    ← the naive order. nothing will ever release it.
 ord_a8008a53…  RELEASED    ← the saga compensated.
```

---

## 6. Use case D — compensation itself fails

```bash
npm run lab -- scenario compensation-fails
```

```
→ ✔ PAYMENT
→ ✘ CREATE_SHIPMENT              Carrier unavailable
↩ ✘ COMPENSATE_PAYMENT           Refund failed: provider_error
↩ ✔ COMPENSATE_RESERVE_INVENTORY ← kept going anyway
order FAILED · saga FAILED · payment STILL CAPTURED $399
⚠ the system is NOT consistent — a human has to resolve this
```

Three things to notice:

1. **It did not stop at the failure.** Stock was released anyway. Giving up
   would leave inventory held for an order that is definitively dead.
2. **The order is `FAILED`, not `CANCELLED`.** `CANCELLED` promises nothing is
   owed. That promise would be a lie here.
3. **This is the honest limit of the pattern.** A transaction's atomicity is
   guaranteed by the database. A saga's is *attempted* by your code, and can
   fail.

---

## 7. Watch it happen live

The best single exercise in the project:

1. Open <http://localhost:3008> — the **storefront**
2. Put Terminal 2 (`npm run dev`) next to the browser
3. Add a laptop, checkout, tick **"Warehouse can't ship it"**, **Place order**
4. Watch the page say **"We're preparing your order"** with a live progress
   list, then resolve to cancelled-and-refunded over ~6 seconds
5. Expand **"Behind the scenes"** at the bottom — the saga steps that produced
   the polite message above it
6. Now open <http://localhost:3007> and click the same order to see the
   operator's version of the same event

Then do it again with mode `NAIVE` and watch it stop dead at `SHIPPING`.

> The 700ms pause between steps is artificial (`SAGA_STEP_DELAY_MS` in
> `services/saga-orchestrator/.env`), purely so it is watchable. Set it to 0 for
> realistic speed.

---

## 8. Now read the code — in this order

Four files, ~770 lines, are the entire lesson.

**1. The rules** — [`order-state-machine.ts`](../services/order-service/src/domain/order-state-machine.ts) · 129 lines

The transition table. Read `ORDER_TRANSITIONS` and ask, for each state, *why is
that move allowed and that one not?* Note `COMPLETED: []` — terminal on purpose.

**2. The wrong way** — [`naive-flow.ts`](../services/order-service/src/naive/naive-flow.ts) · 175 lines

Read it and try to find the bug. You will not find a missing line — you will
find a **missing capability**. There is nowhere to put the rollback.

**3. The pattern** — [`definition.ts`](../services/saga-orchestrator/src/saga/definition.ts) · 249 lines

`CREATE_ORDER_SAGA` — an ordered list of steps, each paired with its inverse.
That data structure *is* the Saga pattern.

**4. The engine** — [`executor.ts`](../services/saga-orchestrator/src/saga/executor.ts) · 220 lines

Forward loop, then the backward loop. Notice `updateSagaState` is called
**before** every step, not just after — that is what makes the saga survive
`kill -9`.

Then, when you want the depth:

| Doc | Covers |
| --- | --- |
| [01-microservices](01-microservices.md) | Why six databases |
| [02-distributed-transactions](02-distributed-transactions.md) | Why no rollback; why not 2PC |
| [04-saga-orchestration](04-saga-orchestration.md) | The orchestrator |
| [06-compensation](06-compensation.md) | Undo that can fail |

---

## 9. Break things yourself

```bash
# kill a database mid-flow
docker compose stop inventory-db      # then place an order in the panel
docker compose start inventory-db

# freeze a service (a hang, not a crash — the caller times out)
kill -STOP $(ss -ltnp | grep :3002 | grep -oP 'pid=\K[0-9]+')
kill -CONT $(ss -ltnp | grep :3002 | grep -oP 'pid=\K[0-9]+')

# kill the orchestrator mid-saga, then look at saga_db
npm run lab -- scenario shipping-fails &
sleep 2 && kill $(ss -ltnp | grep :3006 | grep -oP 'pid=\K[0-9]+')
```

```bash
# start completely fresh
npm run infra:nuke && npm run infra:up
```
