import { outboundTraceHeaders, type Logger } from '@saga/observability';
import { AppError, ServiceUnavailableError, TimeoutError, type FailureClass } from './errors.js';

export interface ServiceRequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Deliberately short. We want to SEE timeouts, not wait them out. */
  timeoutMs?: number;
  /** Who we are calling, for logs. */
  target: string;
  logger: Logger;
}

/**
 * Synchronous service-to-service call.
 *
 * Every line here is about one idea: a network call has THREE outcomes, not two.
 *
 *   1. We got a response.                              -> we know what happened
 *   2. The connection was refused / DNS failed.        -> it definitely did not happen
 *   3. We gave up waiting.                             -> WE DO NOT KNOW
 *
 * Case 3 is not a failure. It is an absence of information. The remote service
 * may have completed the work perfectly and lost only the response on the way
 * back. Code that collapses case 3 into case 2 is code that will refund
 * customers who were never charged, and charge customers twice.
 *
 * So: timeouts become TimeoutError (failureClass UNKNOWN), connection errors
 * become ServiceUnavailableError (TRANSIENT), and an error response is
 * re-thrown with the failure class the REMOTE service assigned it -- because
 * the remote knows whether a declined card is worth retrying and we do not.
 */
export async function serviceRequest<T>(opts: ServiceRequestOptions): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...outboundTraceHeaders(),
    ...opts.headers,
  };

  opts.logger.debug({ target: opts.target, method: opts.method, url: opts.url }, `calling ${opts.target}`);

  let response: Response;
  try {
    response = await fetch(opts.url, {
      method: opts.method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: controller.signal,
    });
  } catch (err) {
    const elapsed = Date.now() - startedAt;

    if (controller.signal.aborted) {
      opts.logger.warn(
        { target: opts.target, url: opts.url, timeoutMs, elapsedMs: elapsed },
        `TIMEOUT calling ${opts.target} - outcome is UNKNOWN, not failed`,
      );
      throw new TimeoutError(
        `Timed out after ${timeoutMs}ms calling ${opts.target} (${opts.method} ${opts.url}). ` +
          `The operation MAY have completed. Do not assume it failed.`,
        { target: opts.target, url: opts.url, timeoutMs },
      );
    }

    opts.logger.warn({ target: opts.target, url: opts.url, err }, `cannot reach ${opts.target}`);
    throw new ServiceUnavailableError(`Cannot reach ${opts.target} (${opts.method} ${opts.url})`, {
      target: opts.target,
      cause: (err as Error).message,
    });
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  const parsed: unknown = text.length > 0 ? safeJson(text) : undefined;

  if (!response.ok) {
    const remote = (parsed as { error?: { code?: string; message?: string; failureClass?: FailureClass } })?.error;
    throw new AppError({
      message: remote?.message ?? `${opts.target} responded ${response.status}`,
      status: response.status,
      code: remote?.code ?? `UPSTREAM_${response.status}`,
      // Trust the remote's own classification. It knows its domain; we don't.
      failureClass: remote?.failureClass ?? (response.status >= 500 ? 'TRANSIENT' : 'PERMANENT'),
      details: { target: opts.target, url: opts.url, status: response.status, body: parsed },
    });
  }

  return parsed as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
