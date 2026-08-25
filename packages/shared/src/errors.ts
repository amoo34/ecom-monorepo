/**
 * Errors carry a FAILURE CLASS, not just a status code.
 *
 * This distinction is the whole basis of a sane retry policy (Phase 9/21), and
 * it is the thing most codebases get wrong by lumping everything into
 * "something broke, try again":
 *
 *   PERMANENT  Retrying will produce the identical failure. The card was
 *              declined; the SKU does not exist; the payload is malformed.
 *              Retrying is pure waste, and if you retry forever you have built
 *              a denial-of-service against yourself. -> compensate instead.
 *
 *   TRANSIENT  The operation definitely did NOT take effect, and conditions may
 *              improve. Connection refused, RabbitMQ down, deadlock detected.
 *              -> retry with backoff.
 *
 *   UNKNOWN    We do not know whether it took effect. A timeout is the classic
 *              case: the request may have been fully processed and only the
 *              RESPONSE was lost. This is the hardest class and the reason
 *              idempotency keys exist. You may retry ONLY if the operation is
 *              idempotent; otherwise you must go and ask what happened.
 *
 * Treating UNKNOWN as PERMANENT refunds a customer who was never charged.
 * Treating UNKNOWN as TRANSIENT charges them twice. Neither is acceptable,
 * which is why Scenario 5 exists.
 */
export type FailureClass = 'PERMANENT' | 'TRANSIENT' | 'UNKNOWN';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly failureClass: FailureClass;
  readonly details: unknown;

  constructor(opts: {
    message: string;
    status: number;
    code: string;
    failureClass: FailureClass;
    details?: unknown;
    cause?: unknown;
  }) {
    super(opts.message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.status = opts.status;
    this.code = opts.code;
    this.failureClass = opts.failureClass;
    this.details = opts.details;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super({ message, status: 400, code: 'VALIDATION_FAILED', failureClass: 'PERMANENT', details });
  }
}

export class NotFoundError extends AppError {
  constructor(what: string, id: string) {
    super({
      message: `${what} "${id}" not found`,
      status: 404,
      code: 'NOT_FOUND',
      failureClass: 'PERMANENT',
      details: { what, id },
    });
  }
}

export class ConflictError extends AppError {
  constructor(message: string, details?: unknown) {
    super({ message, status: 409, code: 'CONFLICT', failureClass: 'PERMANENT', details });
  }
}

/** An attempted state-machine move that the model forbids. Never retryable. */
export class InvalidStateTransitionError extends AppError {
  constructor(entity: string, from: string, to: string, allowed: readonly string[]) {
    super({
      message: `${entity} cannot move ${from} -> ${to}. Allowed from ${from}: [${allowed.join(', ') || 'none, terminal state'}]`,
      status: 409,
      code: 'INVALID_STATE_TRANSITION',
      failureClass: 'PERMANENT',
      details: { entity, from, to, allowed },
    });
  }
}

/** The downstream did not run. Safe to retry. */
export class ServiceUnavailableError extends AppError {
  constructor(message: string, details?: unknown) {
    super({ message, status: 503, code: 'SERVICE_UNAVAILABLE', failureClass: 'TRANSIENT', details });
  }
}

/** We have NO IDEA whether the downstream ran. Do not assume failure. */
export class TimeoutError extends AppError {
  constructor(message: string, details?: unknown) {
    super({ message, status: 504, code: 'TIMEOUT', failureClass: 'UNKNOWN', details });
  }
}

/** A deliberate, configured failure from the failure-injection framework. */
export class InjectedFailureError extends AppError {
  constructor(message: string, failureClass: FailureClass = 'PERMANENT', details?: unknown) {
    super({ message, status: 500, code: 'INJECTED_FAILURE', failureClass, details });
  }
}

export function failureClassOf(err: unknown): FailureClass {
  if (err instanceof AppError) return err.failureClass;
  // Node's socket-level errors: the request never landed.
  const code = (err as { code?: string } | null)?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'EAI_AGAIN') {
    return 'TRANSIENT';
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return 'UNKNOWN';
  }
  // A bug in our own code. Retrying a bug just runs the bug again.
  return 'PERMANENT';
}
