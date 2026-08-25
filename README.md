# saga-ecommerce

A deliberately-broken microservices e-commerce system, built to make distributed
transactions **visible**.

This is a learning lab, not a product. It optimises for observability and for
reproducible failure, not for elegance or line count. Where a clever abstraction
would hide a concept, the concept wins.

---

## Current status: **Phase 5 complete**

Seven services, six databases, and a working saga with compensation. Place an
order with `shipping fails` ticked and watch it go
`PENDING → INVENTORY_RESERVED → PAID → CANCELLING → CANCELLED` on its own while
the saga refunds the card and releases the stock. Run the same failure in
`NAIVE` mode and the customer stays charged forever.

```bash
npm run lab -- scenario shipping-fails-naive   # the disaster
npm run lab -- scenario shipping-fails         # the fix
npm run lab -- scenario compensation-fails     # the honest limit
```

| Phase  | What it adds                              | Status |
| ------ | ----------------------------------------- | ------ |
| **1**  | Basic microservices, database-per-service | ✅ done |
| **2**  | Naive distributed transaction             | ✅ done |
| **3**  | Demonstrate the inconsistency             | ✅ done |
| **4**  | Saga orchestration                        | ✅ done |
| **5**  | Compensation                              | ✅ done |
| 6      | RabbitMQ                                  | next   |
| 7      | Transactional Outbox                      |        |
| 8      | Idempotency                               |        |
| 9      | Retries + DLQ                             |        |
| 10     | Failure injection                         |        |
| 11     | Saga choreography                         |        |
| 12     | Concurrency                               |        |
| 13     | Observability                             |        |
| 14     | Testing                                   |        |
| 15     | Production architecture review            |        |

---

## Quickstart

```bash
npm install
npm run infra:up      # 6 postgres + rabbitmq + redis
npm run dev           # 7 services + 2 clients, colour-prefixed logs
```

Then open:

| | | |
| --- | --- | --- |
| 🛒 **<http://localhost:3008>** | **Storefront** | shop as a customer — this is how you *use* the system |
| 🔧 **<http://localhost:3007>** | **Control panel** | operator view — saga steps, failure injection, service health |
| | `:3000` | the API gateway. JSON only, no UI. |

In a second terminal, for the things a UI cannot show you:

```bash
npm run lab -- health                              # is everything alive?
npm run lab -- isolation                           # why sagas have to exist
npm run lab -- scenario list                       # the failure scenarios
npm run lab -- scenario all                        # run every one
npm run lab -- state ord_xxx                       # all six databases at once
```

### Three views, on purpose

|  | Storefront (`:3008`) | Control panel (`:3007`) | Lab CLI |
| --- | --- | --- | --- |
| Audience | a customer | an operator | you, debugging |
| Sees | only what a shop should show | what services **say** over their APIs | what is **actually in six databases** |
| Credentials | none | none | all six databases |
| Good for | feeling eventual consistency | watching a saga move, live | catching a service that is wrong |

The storefront is the one that makes eventual consistency *visceral*. Check out
with the test card `4000 0000 0000 0002`, or tick "warehouse can't ship it", and
watch the page say **"We're preparing your order"** for a few seconds before it
resolves to cancelled-and-refunded. A transactional system would have shown one
spinner and one final answer; this shows the truth, which is that the outcome
did not exist yet when the page loaded.

The panel is an **instrument, not a shop**. It exists to make state transitions,
compensation and inconsistency watchable in real time. It fans out to seven
services from the browser rather than calling one aggregation endpoint, so the
topology stays visible in DevTools' network tab.

It lives in `apps/`, not `services/` — it owns no data, holds no credentials,
and nothing depends on it being up. Because it is served from a different origin
than the API, the gateway has to opt in with CORS headers; watch DevTools for
the `OPTIONS` preflight before each `POST`.

The CLI stays essential: it bypasses the services entirely. When Phase 3 leaves
an order `PENDING` while the customer's card has been charged, the panel will
show you an order that looks merely unfinished — and the CLI will show you the
money.

> **Docker note for this machine:** Docker Desktop's daemon does not start here,
> but the *system* daemon (systemd `docker.service`) runs fine. If `docker ps`
> ever says *"Docker Desktop is unable to start"*, the CLI is pointed at the
> wrong socket — fix it once with:
>
> ```bash
> docker context use default     # /var/run/docker.sock, the system daemon
> docker context ls              # the * shows which one is active
> ```
>
> Nothing in this project needs Docker Desktop.

Host port `5432` is usually taken by a local Postgres, so the lab databases start
at `5433`.

---

## Layout

```
saga-ecommerce/
├── apps/                      clients. no databases, no credentials.
│   ├── storefront/            :3008   the shop a CUSTOMER sees
│   └── control-panel/         :3007   the view an OPERATOR sees
│
├── services/
│   ├── api-gateway/           :3000   no database, owns no data
│   ├── order-service/         :3001   order_db        :5433
│   ├── inventory-service/     :3002   inventory_db    :5434
│   ├── payment-service/       :3003   payment_db      :5435
│   ├── shipping-service/      :3004   shipping_db     :5436
│   ├── notification-service/  :3005   notification_db :5437
│   └── saga-orchestrator/     :3006   saga_db         :5438
│
├── packages/
│   ├── shared/                db, transactions, migrations, http, errors
│   ├── observability/         trace context, structured logging
│   └── events/                event envelope + contracts
│
├── tools/lab/                 operator CLI — the only thing that may touch
│                              every database at once
│
├── docs/
└── docker-compose.yml
```

Each service is an independent Node process with:

- its own `.env` holding **only its own** database credentials,
- its own `migrations/` applied at boot,
- a startup assertion that refuses to run if pointed at anyone else's database.

Services run on the host rather than in containers, deliberately: `console.log`
and a debugger stay one keystroke away, which matters more here than production
fidelity. Only infrastructure is containerised.

---

## Docs

| Doc                                                  | Covers                                               |
| ---------------------------------------------------- | ---------------------------------------------------- |
| **[WALKTHROUGH.md](docs/WALKTHROUGH.md)**                 | **Start here** — run it, watch it, then read it     |
| [ROADMAP.md](docs/ROADMAP.md)                             | All 15 phases, and **why rollback does not exist**  |
| [00-architecture.md](docs/00-architecture.md)             | Service boundaries, ownership, design decisions     |
| [01-microservices.md](docs/01-microservices.md)           | Database-per-service, and the problem it creates    |
| [02-distributed-transactions.md](docs/02-distributed-transactions.md) | Why a DB transaction cannot save you; why not 2PC |
| [04-saga-orchestration.md](docs/04-saga-orchestration.md) | The orchestrator, persisted saga state              |
| [06-compensation.md](docs/06-compensation.md)             | Compensating transactions, and when they fail       |

Later phases add the remaining sixteen documents.

---

## Ground rules this project holds itself to

1. **Never query another service's database.** Enforced by separate Postgres
   servers with separate credentials, plus a boot-time assertion.
2. **Show the problem before the solution.** Every pattern arrives only after
   the failure it fixes has been demonstrated on real data.
3. **No magic.** Raw SQL, hand-written transactions, hand-written migrations,
   hand-written retry logic. No ORM, no saga framework.
4. **Assume at-least-once delivery.** Messages will arrive twice, out of order,
   and after the sender gave up. The system must behave anyway.
5. **A timeout is not a failure.** It is an absence of information, and the two
   must never be conflated in code.
