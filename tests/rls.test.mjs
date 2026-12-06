import assert from 'node:assert/strict';
import test from 'node:test';
import { createHelpdesk, createTestDatabase } from './helpers.mjs';

// These tests talk to PostgreSQL as the application's own roles. What they prove is enforced by the
// database (privileges and row-level security), not by application code.

const denied = { code: '42501' }; // insufficient_privilege, also raised for RLS WITH CHECK violations

async function withDatabase(fn) {
  const database = await createTestDatabase();
  const db = database.open();
  try {
    await fn({ database, db });
  } finally {
    await db.close();
    await database.drop();
  }
}

test('application roles are neither superusers nor table owners and cannot bypass row-level security', async () => {
  await withDatabase(async ({ database, db }) => {
    for (const role of ['readonly', 'ticket', 'reviewer', 'worker', 'usage']) {
      const [{ current_user, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb }] = (
        await db.tx(role, 'acme', (c) =>
          c.query(`SELECT current_user, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
                          FROM pg_roles WHERE rolname = current_user`),
        )
      ).rows;
      assert.equal(current_user, 'cd_' + role);
      assert.deepEqual([rolsuper, rolbypassrls, rolcreaterole, rolcreatedb], [false, false, false, false]);
    }
    const tables = await database.query(
      "SELECT tablename, tableowner, c.relrowsecurity AS rowsecurity, c.relforcerowsecurity AS forcerowsecurity FROM pg_tables t JOIN pg_class c ON c.relname = t.tablename AND c.relnamespace = 'public'::regnamespace WHERE schemaname = 'public' AND tablename <> 'schema_migrations' AND tablename <> 'config' AND tablename <> 'tenants'",
    );
    assert.ok(tables.rowCount >= 8);
    for (const row of tables.rows) {
      assert.equal(row.tableowner, 'cd_owner', row.tablename);
      assert.ok(row.rowsecurity && row.forcerowsecurity, row.tablename + ' has forced row-level security');
    }
  });
});

test('a transaction sees only its own tenant, and nothing when no tenant is set', async () => {
  await withDatabase(async ({ db }) => {
    const tickets = (tenant) =>
      db.tx(
        'readonly',
        tenant,
        async (c) => (await c.query('SELECT tenant_id, id FROM tickets ORDER BY id')).rows,
      );
    assert.deepEqual(await tickets('acme'), [
      { tenant_id: 'acme', id: 'T-1001' },
      { tenant_id: 'acme', id: 'T-1002' },
    ]);
    assert.deepEqual(await tickets('globex'), [{ tenant_id: 'globex', id: 'T-2001' }]);
    assert.deepEqual(await tickets('unknown-tenant'), []);
    // Fail closed: without app.tenant_id the policy compares against NULL.
    assert.deepEqual(await tickets(undefined), []);
    const balances = await db.tx(
      'readonly',
      'globex',
      async (c) => (await c.query('SELECT id FROM order_balances')).rows,
    );
    assert.deepEqual(balances, [{ id: 'O-2001' }]);
    // A WHERE clause cannot widen the view either.
    const probe = await db.tx('readonly', 'acme', (c) =>
      c.query("SELECT id FROM order_balances WHERE id = 'O-2001' OR true"),
    );
    assert.deepEqual(
      probe.rows.map((r) => r.id),
      ['O-1001', 'O-1002'],
    );
  });
});

test('the same ticket and order ids resolve per tenant, and a tenant cannot read or write another tenant through the helpdesk', async () => {
  const desk = await createHelpdesk({ agentToken: 'agent', reviewerToken: 'reviewer' });
  try {
    await desk.database.query("INSERT INTO tenants(id) VALUES ('initech')");
    await desk.database.query(
      "INSERT INTO tickets(tenant_id,id,customer) VALUES ('initech','T-1001','C-9001')",
    );
    await desk.database.query(
      "INSERT INTO orders(tenant_id,id,ticket,amount_cents) VALUES ('initech','O-1001','T-1001',9900)",
    );
    const read = (tenantId, ticketId, orderId = 'O-1001') =>
      desk.execute('lookup_order', { orderId }, { tenantId, ticketId });
    assert.equal((await read('acme', 'T-1001')).amountCents, 4900);
    assert.equal((await read('initech', 'T-1001')).amountCents, 9900);
    await assert.rejects(read('acme', 'T-2001', 'O-2001'), { code: 'not_found' });
    await assert.rejects(read('globex', 'T-1001'), { code: 'not_found' });
    await assert.rejects(read('globex', 'T-2001', 'O-1001'), { code: 'not_found' });
    // A refund request and its approval stay inside the tenant that made them.
    const approval = await desk.execute(
      'request_refund',
      { orderId: 'O-2001', amountCents: 100, reason: 'Late' },
      { tenantId: 'globex', ticketId: 'T-2001' },
    );
    assert.deepEqual(await desk.listApprovals(undefined, 'acme'), []);
    await assert.rejects(desk.decide(approval.id, 'deny', { tenantId: 'acme' }), { code: 'not_found' });
    assert.equal((await desk.decide(approval.id, 'deny', { tenantId: 'globex' })).status, 'denied');
  } finally {
    await desk.close();
  }
});

test('row-level security rejects writes that name another tenant', async () => {
  await withDatabase(async ({ db }) => {
    await assert.rejects(
      db.tx('ticket', 'acme', (c) =>
        c.query("INSERT INTO notes(tenant_id,ticket,body) VALUES ('globex','T-2001','planted')"),
      ),
      denied,
    );
    // Moving an existing row to another tenant is refused as well.
    await assert.rejects(
      db.tx('ticket', 'acme', (c) => c.query("UPDATE lookups SET tenant_id = 'globex'")),
      denied,
    );
    const notes = await db.tx('readonly', 'globex', async (c) => (await c.query('SELECT * FROM notes')).rows);
    assert.deepEqual(notes, []);
  });
});

test('the read-only role cannot write anything: INSERT, UPDATE and DELETE fail in the database', async () => {
  await withDatabase(async ({ db }) => {
    const attempts = [
      "INSERT INTO notes(tenant_id,ticket,body) VALUES ('acme','T-1001','x')",
      "INSERT INTO approvals(tenant_id,id,ticket,data) VALUES ('acme','a','T-1001','{}')",
      "UPDATE tickets SET deleted = true WHERE id = 'T-1001'",
      "UPDATE approvals SET data = '{}'",
      'DELETE FROM notes',
      'DELETE FROM tickets',
      'TRUNCATE notes',
    ];
    for (const sql of attempts)
      await assert.rejects(
        db.tx('readonly', 'acme', (c) => c.query(sql)),
        denied,
        sql,
      );
    // Tables it was never granted are not even readable.
    for (const table of ['ledger_entries', 'refund_jobs', 'lookups', 'responses', 'orders', 'accounts'])
      await assert.rejects(
        db.tx('readonly', 'acme', (c) => c.query('SELECT 1 FROM ' + table)),
        denied,
        table,
      );
    // A read-only session is not made writable by SET ROLE or by the schema owner's role.
    await assert.rejects(
      db.tx('readonly', 'acme', (c) => c.query('SET ROLE cd_owner')),
      denied,
    );
    await assert.rejects(
      db.tx('readonly', 'acme', (c) => c.query('SET ROLE cd_worker')),
      denied,
    );
  });
});

test('the ticket role cannot touch payments, the ledger or the queue', async () => {
  await withDatabase(async ({ db }) => {
    const ledger =
      "INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ('acme','a','O-1001',100,'forged',0)";
    for (const sql of [
      ledger,
      'SELECT * FROM ledger_entries',
      'SELECT * FROM refund_jobs',
      "INSERT INTO refund_jobs(tenant_id,approval_id,created_at,state,due_at) VALUES ('acme','a',0,'ready',0)",
      "UPDATE orders SET amount_cents = 1 WHERE id = 'O-1001'",
      'SELECT * FROM orders',
      'UPDATE tickets SET deleted = true',
      "UPDATE approvals SET data = jsonb_set(data, '{status}', '\"approved\"')",
      'DELETE FROM notes',
      'DELETE FROM accounts',
    ])
      await assert.rejects(
        db.tx('ticket', 'acme', (c) => c.query(sql)),
        denied,
        sql,
      );
    // What it is allowed to do works.
    await db.tx('ticket', 'acme', (c) =>
      c.query("INSERT INTO notes(tenant_id,ticket,body) VALUES ('acme','T-1001','ok')"),
    );
  });
});

test('the reviewer role decides approvals and enqueues jobs but cannot write the ledger', async () => {
  await withDatabase(async ({ db }) => {
    const ledger =
      "INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ('acme','a','O-1001',100,'forged',0)";
    await assert.rejects(
      db.tx('reviewer', 'acme', (c) => c.query(ledger)),
      denied,
    );
    await assert.rejects(
      db.tx('reviewer', 'acme', (c) => c.query('SELECT * FROM ledger_entries')),
      denied,
    );
    await assert.rejects(
      db.tx('reviewer', 'acme', (c) => c.query('UPDATE orders SET amount_cents = 1')),
      denied,
    );
  });
});

test('only the refund-worker role writes the ledger, append-only, once per approval, inside its tenant', async () => {
  await withDatabase(async ({ database, db }) => {
    await database.query(
      "INSERT INTO approvals(tenant_id,id,ticket,data) VALUES ('acme','a1','T-1001','{}'), ('globex','g1','T-2001','{}')",
    );
    const debit = (tenant, approval, order, cents = 100) =>
      db.tx('worker', tenant, (c) =>
        c.query(
          'INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ($1,$2,$3,$4,$5,0)',
          [tenant, approval, order, cents, 'p_' + approval],
        ),
      );
    await debit('acme', 'a1', 'O-1001');
    // Exactly one debit per approval, enforced by a unique constraint.
    await assert.rejects(debit('acme', 'a1', 'O-1001'), { code: '23505' });
    // The worker's transaction tenant must match the row it writes (the row names globex inside an acme transaction).
    await assert.rejects(
      db.tx('worker', 'acme', (c) =>
        c.query(
          "INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ('globex','g1','O-2001',100,'p',0)",
        ),
      ),
      denied,
    );
    await debit('globex', 'g1', 'O-2001');
    // Append-only: no UPDATE, DELETE or TRUNCATE for anyone application-side.
    for (const sql of [
      'UPDATE ledger_entries SET amount_cents = 1',
      'DELETE FROM ledger_entries',
      'TRUNCATE ledger_entries',
    ])
      await assert.rejects(
        db.tx('worker', 'acme', (c) => c.query(sql)),
        denied,
        sql,
      );
    // Other roles read balances only through the view, scoped to their tenant.
    const balance = (tenant) =>
      db.tx(
        'readonly',
        tenant,
        async (c) => (await c.query('SELECT id, refunded_cents FROM order_balances ORDER BY id')).rows,
      );
    assert.deepEqual(await balance('acme'), [
      { id: 'O-1001', refunded_cents: 100 },
      { id: 'O-1002', refunded_cents: 0 },
    ]);
    assert.deepEqual(await balance('globex'), [{ id: 'O-2001', refunded_cents: 100 }]);
  });
});

test('the agent path cannot write the ledger, even with a crafted tool call', async () => {
  const desk = await createHelpdesk({ agentToken: 'agent', reviewerToken: 'reviewer' });
  try {
    const scope = { tenantId: 'acme', ticketId: 'T-1001' };
    await desk.execute('lookup_order', { orderId: 'O-1001' }, scope);
    const injection =
      "'); INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ('acme','x','O-1001',4900,'forged',0); --";
    const crafted = [
      ['request_refund', { orderId: 'O-1001', amountCents: 100, reason: injection }],
      ['update_ticket', { note: injection }],
      [
        'request_refund',
        { orderId: 'O-1001', amountCents: 100, reason: 'x', providerId: 'forged', ledger: true },
      ],
      ['request_refund', { orderId: "O-1001'; DELETE FROM notes; --", amountCents: 100, reason: 'x' }],
      ['record_ledger_entry', { orderId: 'O-1001', amountCents: 4900 }],
      ['request_refund', { orderId: 'O-1001', amountCents: 100, reason: 'x', tenantId: 'globex' }],
    ];
    for (const [name, args] of crafted) await desk.rawExecute(name, args, scope).catch(() => {});
    // The injection text is stored as data, and nothing reached the ledger.
    const ledger = await desk.database.query('SELECT count(*)::int AS n FROM ledger_entries');
    assert.equal(ledger.rows[0].n, 0);
    assert.equal((await desk.execute('lookup_order', { orderId: 'O-1001' }, scope)).refundedCents, 0);
    assert.ok((await desk.getTicket('T-1001')).notes.includes(injection));
    // And the pool the tools run on is refused outright if asked to.
    await assert.rejects(
      desk.db.tx('ticket', 'acme', (c) =>
        c.query(
          "INSERT INTO ledger_entries(tenant_id,approval_id,order_id,amount_cents,provider_id,created_at) VALUES ('acme','x','O-1001',1,'f',0)",
        ),
      ),
      denied,
    );
  } finally {
    await desk.close();
  }
});

test('a worker claims jobs of every tenant and settles each in its own tenant', async () => {
  const desk = await createHelpdesk({ agentToken: 'agent', reviewerToken: 'reviewer' });
  try {
    const acme = { tenantId: 'acme', ticketId: 'T-1001' };
    const globex = { tenantId: 'globex', ticketId: 'T-2001' };
    const first = await desk.execute(
      'request_refund',
      { orderId: 'O-1001', amountCents: 300, reason: 'a' },
      acme,
    );
    const second = await desk.execute(
      'request_refund',
      { orderId: 'O-2001', amountCents: 700, reason: 'g' },
      globex,
    );
    await desk.decide(first.id, 'approve', { deferRefund: true, tenantId: 'acme' });
    await desk.decide(second.id, 'approve', { deferRefund: true, tenantId: 'globex' });
    assert.equal(await desk.processRefund(), true);
    assert.equal(await desk.processRefund(), true);
    assert.equal(await desk.processRefund(), false);
    const rows = await desk.database.query(
      'SELECT tenant_id, approval_id, order_id, amount_cents FROM ledger_entries ORDER BY tenant_id',
    );
    assert.deepEqual(rows.rows, [
      { tenant_id: 'acme', approval_id: first.id, order_id: 'O-1001', amount_cents: 300 },
      { tenant_id: 'globex', approval_id: second.id, order_id: 'O-2001', amount_cents: 700 },
    ]);
    assert.equal((await desk.execute('lookup_order', { orderId: 'O-2001' }, globex)).refundedCents, 700);
    assert.equal((await desk.getTicket('T-2001', 'globex')).notes.length, 1);
    assert.equal((await desk.getTicket('T-1001', 'acme')).notes.length, 1);
  } finally {
    await desk.close();
  }
});
