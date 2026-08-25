import 'dotenv/config';

/**
 * Each service loads the .env sitting in its OWN directory. order-service's
 * .env contains exactly one database URL: its own. It does not hold inventory's
 * credentials, so "just query their table" is not merely discouraged, it is
 * impossible without someone deliberately handing over a password.
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        `Check the .env file in this service's directory (cwd=${process.cwd()}).`,
    );
  }
  return value;
}

export function envString(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`Environment variable ${name} must be an integer, got "${raw}"`);
  return parsed;
}

export function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true' || raw.toLowerCase() === 'yes';
}

/** Where every service lives. Hardcoded on purpose: no service discovery to hide the topology. */
export const SERVICE_URLS = {
  gateway: envString('GATEWAY_URL', 'http://localhost:3000'),
  order: envString('ORDER_SERVICE_URL', 'http://localhost:3001'),
  inventory: envString('INVENTORY_SERVICE_URL', 'http://localhost:3002'),
  payment: envString('PAYMENT_SERVICE_URL', 'http://localhost:3003'),
  shipping: envString('SHIPPING_SERVICE_URL', 'http://localhost:3004'),
  notification: envString('NOTIFICATION_SERVICE_URL', 'http://localhost:3005'),
  saga: envString('SAGA_ORCHESTRATOR_URL', 'http://localhost:3006'),
} as const;
