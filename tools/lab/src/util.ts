import 'dotenv/config';

export const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  dimmer: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
};

export function heading(text: string): void {
  console.log(`\n${c.bold}${c.cyan}${text}${c.reset}`);
  console.log(`${c.dim}${'─'.repeat(text.length)}${c.reset}`);
}

export function ok(text: string): void {
  console.log(`  ${c.green}✔${c.reset} ${text}`);
}

export function bad(text: string): void {
  console.log(`  ${c.red}✘${c.reset} ${text}`);
}

export function info(text: string): void {
  console.log(`  ${c.dim}·${c.reset} ${text}`);
}

export function note(text: string): void {
  console.log(`  ${c.dim}${text}${c.reset}`);
}

export const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';

export const DATABASES = [
  { service: 'order-service', name: 'order_db', port: 5433, url: process.env.ORDER_DB_URL! },
  { service: 'inventory-service', name: 'inventory_db', port: 5434, url: process.env.INVENTORY_DB_URL! },
  { service: 'payment-service', name: 'payment_db', port: 5435, url: process.env.PAYMENT_DB_URL! },
  { service: 'shipping-service', name: 'shipping_db', port: 5436, url: process.env.SHIPPING_DB_URL! },
  { service: 'notification-service', name: 'notification_db', port: 5437, url: process.env.NOTIFICATION_DB_URL! },
] as const;

export async function api<T>(
  path: string,
  init?: RequestInit,
): Promise<{ ok: boolean; status: number; body: T }> {
  const response = await fetch(`${GATEWAY}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { ok: response.ok, status: response.status, body: body as T };
}

export function table(rows: Array<Record<string, unknown>>): void {
  if (rows.length === 0) {
    note('(no rows)');
    return;
  }
  console.table(rows);
}
