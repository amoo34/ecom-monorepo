import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Logger } from '@saga/observability';
import { withTransaction, type Db } from './db.js';

/**
 * A ~60 line migration runner, on purpose.
 *
 * Every service owns its own schema and migrates itself at boot. There is no
 * central "migrate everything" step, because there is no central database.
 * If inventory-service wants to add a column, it does so alone, and no other
 * service's deploy is involved. That independence is most of what "database
 * per service" actually buys you.
 */
export async function runMigrations(opts: {
  pool: Db;
  dir: string;
  logger: Logger;
}): Promise<void> {
  const { pool, dir, logger } = opts;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     TEXT PRIMARY KEY,
      checksum    TEXT NOT NULL,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  const { rows } = await pool.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations',
  );
  const applied = new Map(rows.map((r) => [r.version, r.checksum]));

  let appliedCount = 0;

  for (const file of files) {
    const sql = await readFile(path.join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex').slice(0, 16);
    const previous = applied.get(file);

    if (previous !== undefined) {
      if (previous !== checksum) {
        throw new Error(
          `Migration ${file} was already applied but its contents changed ` +
            `(${previous} -> ${checksum}). Never edit an applied migration; add a new one. ` +
            `For this lab you can also just run: npm run infra:nuke && npm run infra:up`,
        );
      }
      continue;
    }

    // DDL is transactional in Postgres, which is a genuinely nice property:
    // a migration that fails halfway leaves no partial schema behind.
    await withTransaction(
      pool,
      async (tx) => {
        await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [file, checksum]);
      },
      { label: `migrate:${file}`, logger },
    );

    logger.info({ migration: file }, `applied migration ${file}`);
    appliedCount++;
  }

  if (appliedCount === 0) logger.info({ migrations: files.length }, 'schema up to date');
}
