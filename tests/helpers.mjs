import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { adminUrl, migrate, seedDemo } from '../src/db-admin.ts';
import { createDb, roleUrls } from '../src/db.ts';
import { createHelpdesk as create } from '../src/helpdesk.ts';

// Every test gets its own database, cloned from a template that holds the migrated, seeded schema.
// Roles are cluster-wide, so the template is built once per migration content and shared.
const root = new URL('../', import.meta.url);
function schemaHash() {
  const hash = createHash('sha256');
  for (const name of readdirSync(new URL('migrations/', root)).sort())
    hash.update(readFileSync(new URL('migrations/' + name, root)));
  hash.update(readFileSync(new URL('db/seed-demo.sql', root)));
  return hash.digest('hex').slice(0, 12);
}
const LOCK = "pg_advisory_lock(hashtextextended('counterdesk-test-databases', 0))";

async function withAdmin(fn, database) {
  const url = new URL(adminUrl());
  if (database) url.pathname = '/' + database;
  const client = new pg.Client({ connectionString: url.href });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      'PostgreSQL is not reachable (' +
        error.message +
        '). Start it with: docker compose up -d --wait postgres',
    );
  }
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** A throwaway database with the schema and demo tenants. Use .urls for the least-privilege role URLs. */
export async function createTestDatabase() {
  const template = 'cdtest_template_' + schemaHash();
  const name = 'cdtest_' + createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 12);
  await withAdmin(async (admin) => {
    await admin.query('SELECT ' + LOCK);
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [template]);
      if (!exists.rowCount) {
        await admin.query('CREATE DATABASE ' + template);
        const url = new URL(adminUrl());
        url.pathname = '/' + template;
        await migrate(url.href);
        await seedDemo(url.href);
      }
      await admin.query(`CREATE DATABASE ${name} TEMPLATE ${template}`);
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtextextended('counterdesk-test-databases', 0))");
    }
  });
  const base = new URL(adminUrl());
  base.pathname = '/' + name;
  base.username = '';
  base.password = '';
  const urls = roleUrls({ DATABASE_URL: base.href });
  return {
    name,
    urls,
    /** Host and database without credentials: the DATABASE_URL a spawned process needs (passwords are the role defaults). */
    baseUrl: base.href,
    /** Runs SQL as the privileged role, bypassing row-level security. For fixtures and assertions only. */
    query: (sql, params) => withAdmin((client) => client.query(sql, params), name),
    /** A client connected as one of the application roles. */
    async connectAs(role) {
      const client = new pg.Client({ connectionString: urls[role] });
      await client.connect();
      return client;
    },
    open: () => createDb(urls),
    drop: () => withAdmin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)),
  };
}

// Most tests exercise the refund flow, not the lookup rule. This wrapper reads the order first,
// as the agent does. `desk.rawExecute` skips the lookup for the tests that cover the rule itself.
// Pass `database` to share one database between helpdesks (a restart); otherwise a private one is
// created and dropped by desk.close().
export async function createHelpdesk(options = {}) {
  const { database: shared, ...rest } = options;
  const database = shared ?? (await createTestDatabase());
  let desk;
  try {
    desk = await create({ ...rest, db: database.open() });
  } catch (error) {
    if (!shared) await database.drop();
    throw error;
  }
  const execute = desk.execute;
  const close = desk.close;
  desk.database = database;
  desk.close = async () => {
    await close();
    if (!shared) await database.drop();
  };
  desk.rawExecute = execute;
  desk.execute = async (name, input, context) => {
    if (name === 'request_refund') await execute('lookup_order', { orderId: input.orderId }, context);
    return execute(name, input, context);
  };
  return desk;
}
