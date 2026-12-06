import pg from 'pg';
import type { PoolClient } from 'pg';

// Millisecond timestamps are stored as bigint. They fit in a double.
pg.types.setTypeParser(20, (value) => Number(value));

/** One database role per capability. See migrations/001_schema.sql for what each may do. */
export type Role = 'readonly' | 'ticket' | 'reviewer' | 'worker' | 'usage';
export const roles: Role[] = ['readonly', 'ticket', 'reviewer', 'worker', 'usage'];
export const roleName = (role: Role) => 'cd_' + role;

const TENANT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Placeholder passwords for a local database. Refused when NODE_ENV=production. */
export const devPassword = (role: Role) => 'dev-only-' + role;

function passwordFor(env: Record<string, string | undefined>, role: Role): string {
  const configured = env['DB_PASSWORD_' + role.toUpperCase()];
  if (configured) return configured;
  if (env.NODE_ENV === 'production') throw new Error('Set DB_PASSWORD_' + role.toUpperCase());
  return devPassword(role);
}

export const DEFAULT_DATABASE_URL = 'postgres://127.0.0.1:55442/counterdesk';

/**
 * Connection URLs for the four application roles. DATABASE_URL names the host and database and carries
 * no credentials; each role's user name is fixed and its password comes from DB_PASSWORD_<ROLE>.
 */
export function roleUrls(env: Record<string, string | undefined> = process.env): Record<Role, string> {
  const base = new URL(env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const urls = {} as Record<Role, string>;
  for (const role of roles) {
    const url = new URL(base);
    url.username = roleName(role);
    url.password = passwordFor(env, role);
    urls[role] = url.href;
  }
  return urls;
}

export type Queryable = Pick<PoolClient, 'query'>;

export interface Db {
  /**
   * Runs `fn` in one transaction as the given role. With a tenant, `app.tenant_id` is set for the
   * transaction (set_config(..., true), the SET LOCAL equivalent) so row-level security applies.
   * Without one the transaction sees no tenant rows, except what a role's policies allow explicitly.
   */
  tx<T>(role: Role, tenantId: string | undefined, fn: (client: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function setTenant(client: Queryable, tenantId: string) {
  if (!TENANT.test(tenantId)) throw new Error('Invalid tenant id');
  return client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
}

/** Serializes writers that touch one ticket. Released at commit or rollback. */
export function lockTicket(client: Queryable, tenantId: string, ticketId: string) {
  return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tenantId + '/' + ticketId]);
}

export function createDb(urls: Record<Role, string> = roleUrls(), maxPerRole = 5): Db {
  const pools = {} as Record<Role, pg.Pool>;
  for (const role of roles) {
    pools[role] = new pg.Pool({
      connectionString: urls[role],
      max: maxPerRole,
      application_name: 'counterdesk-' + role,
    });
    // An idle connection that the server closed must not crash the process.
    pools[role].on('error', () => {});
  }
  return {
    async tx(role, tenantId, fn) {
      const client = await pools[role].connect();
      try {
        await client.query('BEGIN');
        if (tenantId !== undefined) await setTenant(client, tenantId);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await Promise.all(roles.map((role) => pools[role].end()));
    },
  };
}
