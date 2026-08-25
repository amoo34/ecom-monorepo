import { z } from 'zod';

/**
 * Per-request failure injection.
 *
 * Phase 10 replaces this with a Redis-backed switchboard you can flip at
 * runtime. Until then, failures ride along with the order that should
 * experience them, which has one big advantage for learning: a scenario is
 * completely described by the request that started it. Nothing is hidden in
 * global state, and two people can run different scenarios simultaneously
 * without interfering.
 *
 * The outcomes are chosen to cover the three failure classes:
 *
 *   fail           PERMANENT. The service ran and refused. Retrying is useless.
 *
 *   timeout        UNKNOWN. The service hangs past the caller's deadline. The
 *                  caller learns nothing. The work may or may not have happened.
 *
 *   lost_response  UNKNOWN, and strictly nastier. The service completes the
 *                  work, COMMITS it, and *then* the response is destroyed.
 *                  Indistinguishable from `timeout` at the caller. The money
 *                  moved and nobody upstream knows.
 */
export const failureSimulationSchema = z.object({
  inventory: z.enum(['fail']).optional(),
  payment: z.enum(['fail', 'timeout', 'lost_response']).optional(),
  shipping: z.enum(['fail', 'timeout']).optional(),
  notification: z.enum(['duplicate']).optional(),
  /** Make compensation fail too — Scenario 10. */
  refund: z.enum(['fail']).optional(),
});

export type FailureSimulation = z.infer<typeof failureSimulationSchema>;

/** Header used to pass the directive on service-to-service calls. */
export const SIMULATE_HEADER = 'x-simulate';

export function encodeSimulation(sim: FailureSimulation | undefined): Record<string, string> {
  if (!sim || Object.keys(sim).length === 0) return {};
  return { [SIMULATE_HEADER]: JSON.stringify(sim) };
}

export function decodeSimulation(raw: unknown): FailureSimulation {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed = failureSimulationSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** Hang for longer than any caller's patience, to force a timeout at their end. */
export async function hangForever(ms = 30_000): Promise<never> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  throw new Error('unreachable');
}
