import type { ZodType, ZodTypeDef } from 'zod';
import { ValidationError } from './errors.js';

/**
 * Validate at the edge of the service, then trust the type inside.
 *
 * In a distributed system every inbound payload -- HTTP body or message
 * envelope -- crossed a process boundary and was serialised by code you do not
 * control the deploy of. "It's TypeScript, it's typed" is a compile-time claim
 * about your own process; it says nothing about what just arrived on the wire.
 */
// NOTE the third type parameter. `ZodSchema<T>` is shorthand for
// `ZodType<T, ZodTypeDef, T>` -- it pins the schema's INPUT type equal to its
// output type. That breaks every schema using `.default()`, whose input is
// `T | undefined` while its output is `T`: TypeScript reconciles the two by
// widening T to include `undefined`, and suddenly every defaulted field is
// possibly-undefined at the call site despite Zod guaranteeing otherwise.
// Leaving the input unconstrained lets T infer from the output alone.
export function parseOrThrow<T>(schema: ZodType<T, ZodTypeDef, any>, data: unknown, what: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError(`Invalid ${what}`, result.error.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    })));
  }
  return result.data;
}
