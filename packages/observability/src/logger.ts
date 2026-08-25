import pino, { type Logger } from 'pino';
import { getContext } from './context.js';

export type { Logger };

/**
 * One logger per service. The `mixin` is the important part: every log line
 * automatically gains whatever trace context is ambient at the moment it is
 * written, so no call site has to remember to pass correlationId around.
 *
 * That is what makes `grep <correlationId> *.log` reconstruct an entire saga.
 */
export function createLogger(service: string): Logger {
  const pretty = process.env.LOG_PRETTY !== 'false';
  const level = process.env.LOG_LEVEL ?? 'info';

  return pino({
    level,
    base: { service },
    mixin() {
      const ctx = getContext();
      if (!ctx) return {};
      // `service` from the logger base wins; drop the context copy.
      const { service: _ignored, ...rest } = ctx;
      return rest;
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              singleLine: true,
              ignore: 'pid,hostname,service',
              translateTime: 'HH:MM:ss.l',
              messageFormat: `{service} | {msg}`,
            },
          },
        }
      : {}),
  });
}
