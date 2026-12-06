import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { devPassword, roleName, roles } from './db.ts';

// Privileged operations: schema migrations, role passwords, demo data. Used by `npm run db:*` and by the
// test fixtures. The application itself never holds these credentials.

const root = new URL('../', import.meta.url);

export const DEFAULT_ADMIN_URL = 'postgres://postgres:dev-only-admin@127.0.0.1:55442/counterdesk';

export function adminUrl(env: Record<string, string | undefined> = process.env): string {
  return env.DATABASE_ADMIN_URL ?? DEFAULT_ADMIN_URL;
}

/** Applies migrations/*.sql that have not run yet, then sets the role passwords. Safe to repeat. */
export async function migrate(
  url: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const applied: string[] = [];
  try {
    // Roles are shared by every database in the cluster, so concurrent runs must not interleave.
    await client.query("SELECT pg_advisory_lock(hashtextextended('counterdesk-migrate', 0))");
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const dir = new URL('migrations/', root);
    for (const name of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      if (done.has(name)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(new URL(name, dir), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      applied.push(name);
    }
    for (const role of roles) {
      const configured = env['DB_PASSWORD_' + role.toUpperCase()];
      if (!configured && env.NODE_ENV === 'production')
        throw new Error('Set DB_PASSWORD_' + role.toUpperCase());
      await client.query(
        `ALTER ROLE ${client.escapeIdentifier(roleName(role))} PASSWORD ${client.escapeLiteral(configured ?? devPassword(role))}`,
      );
    }
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(hashtextextended('counterdesk-migrate', 0))")
      .catch(() => {});
    await client.end();
  }
  return applied;
}

export async function seedDemo(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(readFileSync(new URL('db/seed-demo.sql', root), 'utf8'));
  } finally {
    await client.end();
  }
}
