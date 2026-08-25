import { api, bad, c, heading, note, ok, table } from '../util.js';

interface OrderResponse {
  order: {
    id: string;
    status: string;
    totalCents: number;
    correlationId: string;
    coordinationMode: string;
    items: Array<{ sku: string; quantity: number; unitPriceCents: number; lineTotalCents: number }>;
  };
  history?: Array<{ fromStatus: string | null; toStatus: string; actor: string; reason: string; occurredAt: string }>;
}

/** npm run lab -- order create [SKU:QTY ...] */
export async function orderCreateCommand(args: string[]): Promise<void> {
  const items =
    args.length > 0
      ? args.map((arg) => {
          const [sku, qty] = arg.split(':');
          return { sku: sku!, quantity: Number.parseInt(qty ?? '1', 10) };
        })
      : [{ sku: 'SKU-KEYBOARD', quantity: 1 }];

  heading('POST /orders');
  note(`  items: ${items.map((i) => `${i.sku} × ${i.quantity}`).join(', ')}\n`);

  const { status, body } = await api<OrderResponse & { error?: { message: string; code: string } }>('/orders', {
    method: 'POST',
    body: JSON.stringify({ customerId: 'cust-demo', items, coordinationMode: 'NAIVE' }),
  });

  if (status !== 201) {
    bad(`${status} ${body.error?.code ?? ''} — ${body.error?.message ?? JSON.stringify(body)}`);
    return;
  }

  const order = body.order;
  ok(`created ${c.bold}${order.id}${c.reset}`);
  table(
    order.items.map((i) => ({
      sku: i.sku,
      qty: i.quantity,
      unit: `$${(i.unitPriceCents / 100).toFixed(2)}`,
      line: `$${(i.lineTotalCents / 100).toFixed(2)}`,
    })),
  );

  console.log(`
  status          ${c.yellow}${order.status}${c.reset}
  total           $${(order.totalCents / 100).toFixed(2)}
  correlationId   ${c.dim}${order.correlationId}${c.reset}

  ${c.dim}Now check the other services:${c.reset}

      npm run lab -- state ${order.id}

  ${c.dim}Inventory reserved nothing. Payment charged nothing. Shipping shipped
  nothing. This order will sit in PENDING until something drives it forward,
  and building that something -- correctly -- is the rest of the project.${c.reset}
`);
}
