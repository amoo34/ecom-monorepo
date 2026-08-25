import pg from 'pg';
import { api, bad, c, DATABASES, GATEWAY, heading, info, note, ok } from '../util.js';

interface SystemHealth {
  system: string;
  services: Array<{
    service: string;
    url: string;
    reachable: boolean;
    healthy?: boolean;
    database?: { reachable: boolean; name?: string };
    note?: string;
  }>;
}

export async function healthCommand(): Promise<void> {
  heading('Infrastructure (docker compose)');

  for (const db of DATABASES) {
    const client = new pg.Client({ connectionString: db.url, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      const { rows } = await client.query<{ db: string; version: string }>(
        `SELECT current_database() AS db, version() AS version`,
      );
      ok(`${db.name.padEnd(18)} ${c.dim}port ${db.port} · ${rows[0]!.version.split(',')[0]}${c.reset}`);
      await client.end();
    } catch (err) {
      bad(`${db.name.padEnd(18)} ${c.red}${(err as Error).message}${c.reset}`);
      note('    is docker compose up?   npm run infra:up');
    }
  }

  heading('Services');

  const { status, body } = await api<SystemHealth>('/system/health').catch(() => ({
    status: 0,
    body: null as unknown as SystemHealth,
  }));

  if (status === 0 || body === null) {
    bad(`api-gateway unreachable at ${GATEWAY}`);
    note('    start the services with:   npm run dev');
    return;
  }

  for (const service of body.services) {
    if (!service.reachable) {
      if (service.note) {
        info(`${service.service.padEnd(22)} ${c.dim}${service.note}${c.reset}`);
      } else {
        bad(`${service.service.padEnd(22)} ${c.red}unreachable${c.reset} ${c.dim}${service.url}${c.reset}`);
      }
      continue;
    }
    const dbName = service.database?.name ?? '(no database)';
    ok(`${service.service.padEnd(22)} ${c.dim}${service.url} → ${dbName}${c.reset}`);
  }

  console.log(
    `\n  ${body.system === 'ok' ? c.green + 'system ok' : c.yellow + 'system degraded'}${c.reset}\n`,
  );
}
