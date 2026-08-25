# 06 — Compensation

> **Phase 5.** Undoing committed work, and the fact that it can fail.

---

## 1. The problem

`CREATE_SHIPMENT` failed. Three steps have already committed in three different
databases, and one of them moved real money in a system we do not own.

Undo it.

---

## 2. The naive approach

"Reverse the writes."

```sql
UPDATE payments SET status = 'PENDING' WHERE order_id = ...;   -- ✘
DELETE FROM reservations WHERE order_id = ...;                 -- ✘
```

---

## 3. Why it fails

**It lies about history.** The charge *happened*. The customer's bank shows it.
Rewriting our row to `PENDING` makes our database disagree with the bank, which
is a worse problem than the one you started with.

**The money did not come back.** No `UPDATE` to a local table moves funds. The
provider still holds a captured charge. You have made the inconsistency
*invisible* rather than fixing it — strictly the most dangerous outcome.

**It destroys the audit trail.** "Why was this customer charged and refunded?"
is answerable. "Why does this order have no payment history?" is not.

---

## 4. The concept

A **compensating transaction** is a new, forward-moving, committed transaction
whose *business effect* opposes an earlier one.

```
     forward:   CAPTURE  $1899   →  payments row: CAPTURED
compensation:   REFUND   $1899   →  refunds row:  SUCCEEDED
                                    payments row: still exists, now REFUNDED
```

Both facts stay true forever. Exactly like a bank statement — the money went
out, and then it came back, and there are two lines.

### The four rules

**1. Reverse order.** Later steps may depend on earlier ones.

Releasing inventory *before* refunding would open a window where another
customer can buy stock we have been paid for and no longer have.

**2. Only compensate what succeeded.** The failed step committed nothing;
"undoing" it is a no-op at best, destructive at worst. `current_step` in the
database is what tells us where to start.

**3. Compensation must be idempotent.** It runs precisely when things are
already going wrong, and it is retried more than any other operation. Releasing
an already-`RELEASED` reservation must be a contented no-op, not an error.

**4. "Nothing to undo" is SUCCESS, not failure.** If no payment was ever
captured, the refund's goal — *customer not out of pocket* — already holds.
Reporting failure would make the saga retry forever.

```ts
if (!payment) {
  res.json({ refunded: false, alreadySatisfied: true });   // success
  return;
}
```

### Compensation is business logic, not infrastructure

There is no generic inverse of "charge a card". Someone had to decide that the
inverse is a full refund rather than store credit, a restocking fee, or a
partial. **No framework can make that decision for your company.**

---

## 5. How this project implements it

Each step declares its own inverse in
[`definition.ts`](../services/saga-orchestrator/src/saga/definition.ts):

| Forward | Compensation | Idempotent because |
| --- | --- | --- |
| `RESERVE_INVENTORY` | `POST /reservations/release` | skips rows already `RELEASED` |
| `PAYMENT` | `POST /payments/refund` | returns the existing refund if one succeeded |
| `CREATE_SHIPMENT` | `POST /shipments/cancel` | skips `CANCELLED`/`FAILED` shipments |

Verified end to end:

```bash
npm run lab -- scenario shipping-fails
```
```
  → ✔ CREATE_ORDER
  → ✔ RESERVE_INVENTORY
  → ✔ PAYMENT
  → ✘ CREATE_SHIPMENT              Carrier unavailable
  ↩ ✔ COMPENSATE_PAYMENT           ← reverse order: money first
  ↩ ✔ COMPENSATE_RESERVE_INVENTORY ← then stock
  ↩ · COMPENSATE_CREATE_ORDER

payment REFUNDED $1899.00 · reservation RELEASED · order CANCELLED
```

### Some things cannot be compensated at all

Three cases are deliberately built into this system:

**A sent email.** `notification-service` has no inverse. There is no unsend.
This is why notifications are the *last* step, after the outcome is certain.

**A dispatched parcel.** `POST /shipments/cancel` refuses:

```
Shipment shp_x is DISPATCHED and cannot be cancelled. The parcel has left
the warehouse; this needs a return authorisation, which is a different
business process.
```

**A `COMPLETED` order.** Terminal in the state machine, with no path out.
Undoing a delivered order is a *return* — new money movement, new saga.

This is why saga steps should be ordered **cheapest-to-undo first,
hardest-to-undo last**.

---

## 6. When compensation itself fails

```bash
npm run lab -- scenario compensation-fails
```

```
  → ✔ PAYMENT
  → ✘ CREATE_SHIPMENT              Carrier unavailable
  ↩ ✘ COMPENSATE_PAYMENT           Refund failed: provider_error
  ↩ ✔ COMPENSATE_RESERVE_INVENTORY ← kept going anyway
  ↩ · COMPENSATE_CREATE_ORDER

order  FAILED       saga FAILED
payment CAPTURED $399.00     ← THE CUSTOMER IS STILL CHARGED
stock   RELEASED             ← this part did work
```

Three design decisions are visible here, and all three matter.

### It keeps unwinding after a failure

The compensation loop does **not** stop at the first failure. If the refund
fails we still release the stock — abandoning it would leave inventory held for
an order that is definitively dead, making a bad situation worse.

A deliberate asymmetry with the forward path:

> Forward, a failure means **stop and undo**.
> Backward, a failure means **keep going and escalate**.

### The order goes to FAILED, never CANCELLED

`CANCELLED` is a promise that nothing is owed. We may only make it if that is
true. When compensation fails, `FAILED` is the honest state.

**This was a real bug in this codebase.** The first version had
`COMPENSATE_CREATE_ORDER` move the order to `CANCELLED`, which ran *before* the
executor knew the refund had failed — and `CANCELLED` is terminal, so the
correction could not be applied afterwards. The result was an order reading
`CANCELLED` while the customer was still charged $399.

The fix: the final order state is the **saga's** conclusion, decided once by the
executor with full knowledge of every compensation outcome — not an individual
step's business.

### It escalates loudly

```
🚨 saga FAILED: compensation did not complete. MANUAL INTERVENTION REQUIRED.
```

The `refunds` row survives as `FAILED` with `attempt_count` and `last_error` —
the system's durable memory that it still owes a customer money. Phase 9 adds
retry with backoff. Even then, some of these need a human.

---

## 7. Trade-offs

- **You write and test an inverse for every step.** Roughly doubles the surface
  area of every workflow.
- **Compensation is the least-exercised code you own**, and it runs during
  incidents. Test it deliberately — that is what `scenario` exists for.
- **Isolation is gone.** Other transactions observe the intermediate states.
- **It is not guaranteed.** `FAILED` is a reachable terminal state.

That last point is the honest answer to *"is a saga as good as a transaction?"*

**No. It is not.** A transaction's atomicity is guaranteed by the database. A
saga's is *attempted* by your application, and can fail. What you get in
exchange is services that deploy, scale, and fail independently.

---

## 8. When to use it

When steps have meaningful business inverses, and brief inconsistency is
acceptable. Most commerce, booking and fulfilment workflows qualify.

## 9. When NOT to use it

- **When a step has no inverse and is not last.** Redesign the order, or do not
  distribute it.
- **When intermediate states are unacceptable.** Double-entry ledgers, seat
  allocation at the moment of sale.
- **When "usually consistent" is not good enough.** If a `FAILED` saga once a
  month is unacceptable, you need a different architecture — not better
  compensation code.

---

## Exercise

**1.** Run `scenario compensation-fails`. The customer is out $399. Write the
runbook a support engineer would follow: which endpoints, which databases, in
what order, and how they verify they are done.

**2.** The refund runs before the inventory release. Construct a concrete
sequence — two customers, one SKU — where doing it the other way round causes a
real business problem. Be specific about timing.

**3.** `COMPENSATE_CREATE_ORDER` shows as `SKIPPED`. Explain why that is
correct, and what would break if it instead moved the order to `CANCELLED`.

**4.** Add a `SEND_CONFIRMATION` step *between* `PAYMENT` and `CREATE_SHIPMENT`.
Run `scenario shipping-fails`. What is now wrong, and what does it prove about
where irreversible steps belong?

**5.** Hardest: `refunds.next_attempt_at` is set but nothing reads it. Design
the retry loop. How often? How many times? When do you stop and page a human?
What stops two orchestrator instances refunding the same payment twice?
