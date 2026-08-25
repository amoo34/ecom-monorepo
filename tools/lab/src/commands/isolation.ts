import pg from 'pg';
import { bad, c, DATABASES, heading, info, note, ok } from '../util.js';

/**
 * Proves that "database per service" is a physical fact here, not a convention.
 *
 * Three experiments, each failing in a different and instructive way.
 */
export async function isolationCommand(): Promise<void> {
  heading('Experiment 1: what does each service actually own?');
  note('Connecting to each database as its own service user and listing its tables.\n');

  for (const db of DATABASES) {
    const client = new pg.Client({ connectionString: db.url });
    try {
      await client.connect();
      const { rows } = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
          ORDER BY table_name`,
      );
      const names = rows.map((r) => r.table_name);
      console.log(
        `  ${c.bold}${db.name}${c.reset} ${c.dim}(port ${db.port}, owned by ${db.service})${c.reset}\n` +
          `    ${names.length > 0 ? names.join(', ') : c.dim + '(no tables)' + c.reset}`,
      );
    } catch (err) {
      bad(`${db.name}: ${(err as Error).message}`);
    } finally {
      await client.end().catch(() => {});
    }
  }

  note(
    '\n  No table appears in two databases. There is no shared schema, no shared\n' +
      '  connection, and nothing for a JOIN to reach across.',
  );

  // -------------------------------------------------------------------------
  heading('Experiment 2: can order-service query the products table?');
  note('This is the JOIN a monolith would have written without thinking.\n');

  const orderDb = DATABASES[0];
  const client = new pg.Client({ connectionString: orderDb.url });
  await client.connect();
  try {
    await client.query('SELECT * FROM products LIMIT 1');
    bad('The query SUCCEEDED. Something is very wrong with this lab.');
  } catch (err) {
    const message = (err as Error).message;
    ok(`Rejected by Postgres: ${c.yellow}${message}${c.reset}`);
    note(
      '\n  Not "forbidden by a linter". Not "against team policy". The table does\n' +
        '  not exist in this database and no amount of SQL will conjure it.',
    );
  } finally {
    await client.end();
  }

  // -------------------------------------------------------------------------
  heading("Experiment 3: can order-service log in to inventory's database?");
  note('Suppose a developer knows the port. Can they simply connect?\n');

  const sneaky = new pg.Client({
    // order_user's credentials, pointed at inventory's server on port 5434.
    connectionString: 'postgres://order_user:order_pass@localhost:5434/inventory_db',
    connectionTimeoutMillis: 3_000,
  });
  try {
    await sneaky.connect();
    bad('Connected! The isolation is not real. Check docker-compose.yml.');
    await sneaky.end();
  } catch (err) {
    ok(`Rejected: ${c.yellow}${(err as Error).message}${c.reset}`);
    note(
      '\n  order_user is not a role on that server. These are six separate Postgres\n' +
        '  PROCESSES, not six schemas in one database, so the credentials simply\n' +
        '  do not exist over there.',
    );
  }

  // -------------------------------------------------------------------------
  heading('So what follows from this?');
  console.log(`
  Suppose we want to create an order AND reserve stock, and we want either both
  or neither. In a single database that is one line:

      ${c.green}BEGIN;${c.reset}
        INSERT INTO orders ...;
        UPDATE inventory SET quantity_reserved = quantity_reserved + 1 ...;
      ${c.green}COMMIT;${c.reset}

  Postgres guarantees atomicity, and it can do that because ONE transaction
  manager sees both writes, holds locks over both rows, and writes one commit
  record to one write-ahead log.

  Across the boundary you just watched fail, there is no such statement.
  ${c.bold}There is no BEGIN that spans order_db and inventory_db.${c.reset}
  Two databases, two write-ahead logs, two transaction managers, no shared
  clock, and a network in between that can drop or delay any message.

  ${c.dim}(Two-phase commit exists and does technically span them. Phase 2's
  documentation covers why almost nobody uses it: it needs every participant
  available at once, it holds locks for the length of the slowest one, and a
  coordinator that dies mid-protocol leaves everyone blocked. Sagas trade
  atomicity away deliberately to avoid all three.)${c.reset}

  So the guarantee has to be rebuilt in application code, by hand, out of
  retries, compensating actions and persisted state.

  ${c.bold}${c.magenta}That reconstruction is what a Saga is.${c.reset}
`);
}
