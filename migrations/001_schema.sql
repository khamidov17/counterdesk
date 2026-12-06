-- Counterdesk schema: multi-tenant, row-level security, one database role per capability.
-- Applied by a privileged role (see src/db-admin.ts). The application never connects as that role,
-- and never as cd_owner, which owns the tables.

DO $$
DECLARE r text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_owner') THEN
    CREATE ROLE cd_owner NOLOGIN;
  END IF;
  -- Login roles are created without a password. The migration runner sets the passwords.
  FOREACH r IN ARRAY ARRAY['cd_readonly', 'cd_ticket', 'cd_reviewer', 'cd_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r);
    END IF;
  END LOOP;
END $$;

ALTER SCHEMA public OWNER TO cd_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cd_readonly, cd_ticket, cd_reviewer, cd_worker;

SET LOCAL ROLE cd_owner;

CREATE TABLE tenants (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$')
);

-- Deployment-wide payment environment marker (test or live key binding). Not tenant data.
CREATE TABLE config (
  mode text PRIMARY KEY,
  intent text NOT NULL
);

CREATE TABLE tickets (
  tenant_id text NOT NULL REFERENCES tenants (id),
  id text NOT NULL CHECK (id ~ '^T-[0-9]{4,12}$'),
  customer text NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, customer)
);

CREATE TABLE accounts (
  tenant_id text NOT NULL REFERENCES tenants (id),
  id text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE orders (
  tenant_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^O-[0-9]{4,12}$'),
  ticket text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket) REFERENCES tickets (tenant_id, id)
);

CREATE TABLE notes (
  tenant_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket text NOT NULL,
  body text NOT NULL,
  FOREIGN KEY (tenant_id, ticket) REFERENCES tickets (tenant_id, id)
);
CREATE INDEX notes_by_ticket ON notes (tenant_id, ticket, seq);

CREATE TABLE approvals (
  tenant_id text NOT NULL,
  id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  ticket text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, ticket) REFERENCES tickets (tenant_id, id)
);
CREATE INDEX approvals_by_ticket ON approvals (tenant_id, ticket, seq);

CREATE TABLE lookups (
  tenant_id text NOT NULL,
  ticket text NOT NULL,
  order_id text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (tenant_id, ticket, order_id),
  FOREIGN KEY (tenant_id, ticket) REFERENCES tickets (tenant_id, id)
);

CREATE TABLE responses (
  tenant_id text NOT NULL,
  ticket text NOT NULL,
  key text NOT NULL,
  action text NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (tenant_id, ticket, key),
  FOREIGN KEY (tenant_id, ticket) REFERENCES tickets (tenant_id, id)
);

CREATE TABLE refund_jobs (
  tenant_id text NOT NULL,
  approval_id text NOT NULL,
  created_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('ready', 'leased', 'attention', 'done')),
  due_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  window_attempts integer NOT NULL DEFAULT 0,
  lease text,
  last_error text,
  completed_at bigint,
  PRIMARY KEY (tenant_id, approval_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals (tenant_id, id)
);
CREATE INDEX refund_due ON refund_jobs (due_at, approval_id) WHERE state IN ('ready', 'leased');

-- The money ledger. Append-only, and the only table the refund worker writes that nobody else can.
-- At most one debit per approval, enforced here and not only in application code.
CREATE TABLE ledger_entries (
  tenant_id text NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  approval_id text NOT NULL,
  order_id text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  provider_id text NOT NULL,
  created_at bigint NOT NULL,
  UNIQUE (tenant_id, approval_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id)
);

-- Row-level security. Every tenant-owned table is filtered by the transaction-local setting
-- app.tenant_id, which the application sets from the verified token. FORCE applies the policy to the
-- owner too. If the setting is absent the comparison is NULL and no row matches (fail closed).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tickets', 'accounts', 'orders', 'notes', 'approvals', 'lookups', 'responses',
                           'refund_jobs', 'ledger_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true))
       WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants USING (id = current_setting('app.tenant_id', true));

-- The worker claims jobs of any tenant. It sees all rows of refund_jobs, then switches to the job's
-- tenant before touching anything else. Writes still have to match the transaction's tenant.
CREATE POLICY worker_claims_any_tenant ON refund_jobs FOR SELECT TO cd_worker USING (true);
CREATE POLICY worker_update_any_tenant ON refund_jobs FOR UPDATE TO cd_worker USING (true)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- Balances are derived from the ledger. Roles that may not read the ledger read this view instead.
-- It runs with the owner's rights, and the owner is subject to the row policies above.
CREATE VIEW order_balances WITH (security_barrier = true) AS
SELECT o.tenant_id, o.id, o.ticket, o.amount_cents,
       coalesce((SELECT sum(l.amount_cents) FROM ledger_entries l
                 WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id), 0)::integer AS refunded_cents
FROM orders o;

-- Privileges. New tables give PUBLIC nothing, so only the grants below exist.

-- cd_readonly: SELECT only. Used for reads (order lookup, ticket view, approval list).
GRANT SELECT ON tickets, notes, approvals, order_balances TO cd_readonly;

-- cd_ticket: what the agent's tools may write. No access to ledger_entries or refund_jobs.
GRANT SELECT ON tickets, notes, approvals, lookups, responses, order_balances TO cd_ticket;
GRANT INSERT ON notes, approvals, lookups, responses TO cd_ticket;
GRANT UPDATE (at) ON lookups TO cd_ticket;

-- cd_reviewer: the human-approval console. Decides approvals, hands refunds to the queue, closes accounts.
GRANT SELECT ON tickets, notes, approvals, accounts, refund_jobs, order_balances TO cd_reviewer;
GRANT INSERT ON notes TO cd_reviewer;
GRANT INSERT, UPDATE ON refund_jobs TO cd_reviewer;
GRANT UPDATE (data) ON approvals TO cd_reviewer;
GRANT UPDATE (deleted, customer) ON tickets TO cd_reviewer;
GRANT DELETE ON accounts TO cd_reviewer;

-- cd_worker: the only role that can write the ledger.
GRANT SELECT, UPDATE ON refund_jobs TO cd_worker;
GRANT SELECT ON approvals TO cd_worker;
GRANT UPDATE (data) ON approvals TO cd_worker;
GRANT INSERT ON notes TO cd_worker;
GRANT SELECT, INSERT ON ledger_entries TO cd_worker;
GRANT SELECT, INSERT ON config TO cd_worker;

RESET ROLE;
