import { api, bad, c, heading, info, note, ok } from '../util.js';

interface Scenario {
  key: string;
  title: string;
  mode: 'NAIVE' | 'ORCHESTRATED';
  sku: string;
  simulate: Record<string, string>;
  expect: string;
  teaches: string;
}

export const SCENARIOS: Scenario[] = [
  {
    key: 'success',
    title: 'Everything succeeds',
    mode: 'ORCHESTRATED',
    sku: 'SKU-KEYBOARD',
    simulate: {},
    expect: 'order COMPLETED · saga COMPLETED · payment CAPTURED · stock CONFIRMED',
    teaches: 'The happy path. Every saga step commits and nothing is compensated.',
  },
  {
    key: 'inventory-fails',
    title: 'Inventory fails (Scenario 2)',
    mode: 'ORCHESTRATED',
    sku: 'SKU-KEYBOARD',
    simulate: { inventory: 'fail' },
    expect: 'order CANCELLED · no payment · no shipment',
    teaches:
      'Failing on the FIRST step is the cheapest failure there is: nothing had committed, ' +
      'so there is nothing to compensate. Cost of failure rises with how far the saga got.',
  },
  {
    key: 'payment-fails',
    title: 'Payment declined (Scenario 3)',
    mode: 'ORCHESTRATED',
    sku: 'SKU-KEYBOARD',
    simulate: { payment: 'fail' },
    expect: 'stock RELEASED · order CANCELLED · no money moved',
    teaches:
      'One step had committed, so exactly one compensation runs. A declined card is ' +
      'PERMANENT -- retrying would produce the identical decline, so the saga compensates instead.',
  },
  {
    key: 'shipping-fails',
    title: 'Shipping fails — the canonical saga (Scenario 4)',
    mode: 'ORCHESTRATED',
    sku: 'SKU-LAPTOP',
    simulate: { shipping: 'fail' },
    expect: 'payment REFUNDED · stock RELEASED · order CANCELLED',
    teaches:
      'The full unwind, in reverse: refund the money, THEN release the stock, THEN cancel ' +
      'the order. Reverse order matters -- releasing stock first would let another customer ' +
      'buy goods we have already been paid for.',
  },
  {
    key: 'shipping-fails-naive',
    title: 'Shipping fails, NAIVE mode — the disaster (Phase 3)',
    mode: 'NAIVE',
    sku: 'SKU-LAPTOP',
    simulate: { shipping: 'fail' },
    expect: 'order stranded at SHIPPING · payment CAPTURED · stock RESERVED · NOTHING undone',
    teaches:
      'The exact same failure with no compensation. The customer is charged, stock is held ' +
      'forever, and the order cannot even be marked FAILED because the state machine ' +
      'correctly refuses to claim a clean ending. Compare against shipping-fails.',
  },
  {
    key: 'compensation-fails',
    title: 'Compensation itself fails (Scenario 10)',
    mode: 'ORCHESTRATED',
    sku: 'SKU-MONITOR',
    simulate: { shipping: 'fail', refund: 'fail' },
    expect: 'saga FAILED · order FAILED · payment still CAPTURED · stock RELEASED anyway',
    teaches:
      'The honest limit of the pattern. Compensation is not guaranteed. The saga keeps ' +
      'unwinding what it can, then stops and escalates -- and the order goes to FAILED, ' +
      'never CANCELLED, because CANCELLED would falsely promise nothing is owed.',
  },
];

export async function scenarioCommand(key?: string): Promise<void> {
  if (!key || key === 'list') {
    heading('Scenarios');
    for (const s of SCENARIOS) {
      console.log(`  ${c.cyan}${s.key.padEnd(22)}${c.reset} ${s.title}`);
    }
    note('\n  npm run lab -- scenario <key>');
    note('  npm run lab -- scenario all');
    return;
  }

  if (key === 'all') {
    for (const s of SCENARIOS) await runOne(s);
    return;
  }

  const scenario = SCENARIOS.find((s) => s.key === key);
  if (!scenario) {
    bad(`unknown scenario "${key}"`);
    note('  npm run lab -- scenario list');
    return;
  }
  await runOne(scenario);
}

async function runOne(s: Scenario): Promise<void> {
  heading(s.title);
  console.log(`  ${c.dim}mode${c.reset} ${s.mode}   ${c.dim}simulate${c.reset} ${JSON.stringify(s.simulate)}`);
  console.log(`  ${c.dim}${s.teaches}${c.reset}\n`);

  const created = await api<{ order?: { id: string }; error?: { orderId?: string; warning?: string } }>('/orders', {
    method: 'POST',
    body: JSON.stringify({
      customerId: `lab-${s.key}`,
      items: [{ sku: s.sku, quantity: 1 }],
      coordinationMode: s.mode,
      simulate: s.simulate,
    }),
  });

  const orderId = created.body.order?.id ?? created.body.error?.orderId;
  if (!orderId) {
    bad(`could not create order: ${JSON.stringify(created.body)}`);
    return;
  }

  info(`${c.dim}HTTP ${created.status}${c.reset}  order ${orderId}`);
  if (created.body.error?.warning) console.log(`  ${c.red}${created.body.error.warning}${c.reset}`);

  // Only these three are terminal in the order state machine. SHIPPING is NOT
  // -- it is mid-flight for a saga, and treating it as an ending made this
  // runner race the orchestrator and report half-finished sagas.
  //
  // NAIVE needs no polling at all: that flow is synchronous, so by the time the
  // POST returned, whatever state the order is in IS its final state. Which is
  // the point of scenario `shipping-fails-naive` -- it ends, permanently, at
  // SHIPPING, because no state machine transition out of it is honest.
  const TERMINAL = ['COMPLETED', 'CANCELLED', 'FAILED'];
  let status = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    const { body } = await api<{ order: { status: string } }>(`/orders/${orderId}`);
    status = body.order.status;
    if (TERMINAL.includes(status) || s.mode === 'NAIVE') break;
    await new Promise((r) => setTimeout(r, 500));
  }

  const [saga, payments, refunds, reservations, shipments] = await Promise.all([
    api<any>(`/sagas/${orderId}`),
    api<any>(`/payments?orderId=${orderId}`),
    api<any>(`/refunds?orderId=${orderId}`),
    api<any>(`/reservations?orderId=${orderId}`),
    api<any>(`/shipments?orderId=${orderId}`),
  ]);

  const fmt = (rows: any[] | undefined, f: (r: any) => string) =>
    rows && rows.length ? rows.map(f).join(', ') : c.dimmer + 'none' + c.reset;

  console.log('');
  console.log(`  ${c.bold}order${c.reset}        ${statusColor(status)}${status}${c.reset}`);
  console.log(
    `  ${c.bold}saga${c.reset}         ${saga.ok ? statusColor(saga.body.state) + saga.body.state + c.reset : c.dimmer + 'none (NAIVE mode records nothing)' + c.reset}`,
  );
  console.log(`  ${c.bold}payment${c.reset}      ${fmt(payments.body.payments, (p) => `${p.status} $${(p.amountCents / 100).toFixed(2)}`)}`);
  console.log(`  ${c.bold}refund${c.reset}       ${fmt(refunds.body.refunds, (r) => `${r.status} $${(r.amountCents / 100).toFixed(2)}`)}`);
  console.log(`  ${c.bold}reservation${c.reset}  ${fmt(reservations.body.reservations, (r) => `${r.sku}=${r.status}`)}`);
  console.log(`  ${c.bold}shipment${c.reset}     ${fmt(shipments.body.shipments, (x) => x.status)}`);

  if (saga.ok && saga.body.steps) {
    console.log('');
    for (const step of saga.body.steps) {
      const comp = step.direction === 'COMPENSATION';
      const mark = { SUCCESS: '✔', FAILED: '✘', SKIPPED: '·', RUNNING: '…' }[step.status as string] ?? '?';
      const colour = step.status === 'SUCCESS' ? c.green : step.status === 'FAILED' ? c.red : c.dimmer;
      const err = step.error ? `  ${c.dim}${String(step.error).slice(0, 50)}${c.reset}` : '';
      console.log(`   ${comp ? c.yellow + '↩' : c.dim + '→'}${c.reset} ${colour}${mark}${c.reset} ${step.step}${err}`);
    }
  }

  console.log(`\n  ${c.dim}expected: ${s.expect}${c.reset}`);
  console.log(`  ${c.dim}inspect:  npm run lab -- state ${orderId}${c.reset}`);
  if (status === 'FAILED' || (saga.ok && saga.body.state === 'FAILED')) {
    console.log(`  ${c.red}⚠ the system is NOT consistent — a human has to resolve this${c.reset}`);
  }
  console.log('');
}

function statusColor(status: string): string {
  if (status === 'COMPLETED') return c.green;
  if (status === 'FAILED') return c.red;
  if (status === 'CANCELLED' || status === 'COMPENSATED') return c.yellow;
  if (status === 'SHIPPING') return c.red;
  return c.cyan;
}
