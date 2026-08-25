import pg from 'pg';
import type { Logger } from '@saga/observability';

const { Pool } = pg;

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
/** Either a pool (auto-commit, one statement = one transaction) or an open transaction. */
export type Queryable = pg.Pool | pg.PoolClient;

/**
 * Postgres hands NUMERIC/DECIMAL back as a string because it does not fit in a
 * JS double without loss. We sidestep the whole problem by storing money as
 * INTEGER cents. Never store money in a float.
 */

export function createPool(opts: { url: string; service: string; logger: Logger; max?: number }): Db {
  const pool = new Pool({
    connectionString: opts.url,
    max: opts.max ?? 10,
    // Shows up in pg_stat_activity, so you can see which service holds a lock.
    application_name: opts.service,
    // Keep these short: we WANT to see timeouts in this project, not hangs.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });

  pool.on('error', (err) => {
    opts.logger.error({ err }, 'idle postgres client errored');
  });

  return pool;
}

/**
 * Refuses to start if this service is pointed at somebody else's database.
 *
 * A cheap runtime guard for the rule that matters most in this project:
 * NEVER read or write another service's tables. Config drift is the usual way
 * that rule gets broken by accident.
 */
export async function assertOwnDatabase(pool: Db, expected: string, logger: Logger): Promise<void> {
  const { rows } = await pool.query<{ db: string; user: string }>(
    'SELECT current_database() AS db, current_user AS "user"',
  );
  const actual = rows[0]!;
  if (actual.db !== expected) {
    throw new Error(
      `DATABASE OWNERSHIP VIOLATION: this service must connect to "${expected}" ` +
        `but the configured DATABASE_URL points at "${actual.db}". Refusing to start.`,
    );
  }
  logger.info({ database: actual.db, dbUser: actual.user }, `connected to own database "${actual.db}"`);
}

export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

export interface TransactionOptions {
  /** Postgres defaults to READ COMMITTED. Phase 12 plays with the others. */
  isolationLevel?: IsolationLevel;
  /** Shows up in logs so you can tell transactions apart. */
  label?: string;
  logger?: Logger;
}

/**
 * A LOCAL transaction. One database, one connection, real ACID.
 *
 * Everything inside `fn` either commits together or rolls back together, and
 * Postgres guarantees that with no help from us. This is the guarantee we are
 * about to lose the moment a second service is involved -- there is no
 * `BEGIN` that spans order_db and inventory_db, and a Saga is what we build
 * because that BEGIN does not exist.
 *
 * Written out longhand (BEGIN / COMMIT / ROLLBACK, one connection checked out
 * and released by hand) rather than hidden behind an ORM, because seeing the
 * boundary is the point.
 */
export async function withTransaction<T>(
  pool: Db,
  fn: (tx: Tx) => Promise<T>,
  opts: TransactionOptions = {},
): Promise<T> {
  const label = opts.label ?? 'tx';
  const log = opts.logger;

  // Checking out a connection matters: a transaction lives on ONE connection.
  // Run half your statements on the pool and half on the client and you have
  // silently written a bug that only shows up under load.
  const client = await pool.connect();
  const startedAt = Date.now();

  try {
    await client.query('BEGIN');
    if (opts.isolationLevel) {
      await client.query(`SET TRANSACTION ISOLATION LEVEL ${opts.isolationLevel}`);
    }
    log?.debug({ tx: label, isolationLevel: opts.isolationLevel ?? 'READ COMMITTED' }, `BEGIN ${label}`);

    const result = await fn(client);

    await client.query('COMMIT');
    log?.debug({ tx: label, durationMs: Date.now() - startedAt }, `COMMIT ${label}`);
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
      log?.warn({ tx: label, err, durationMs: Date.now() - startedAt }, `ROLLBACK ${label}`);
    } catch (rollbackErr) {
      // The connection is probably dead. Log it; the finally block releases it.
      log?.error({ tx: label, err: rollbackErr }, `ROLLBACK FAILED for ${label}`);
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Postgres error codes we actually care about, spelled out instead of magic strings. */
export const PG_ERROR = {
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  CHECK_VIOLATION: '23514',
  SERIALIZATION_FAILURE: '40001',
  DEADLOCK_DETECTED: '40P01',
  LOCK_NOT_AVAILABLE: '55P03',
} as const;

export function isPgError(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === code;
}
