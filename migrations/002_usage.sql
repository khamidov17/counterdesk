-- Model usage per agent turn, for per-tenant cost totals. Written by its own role.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_usage') THEN
    CREATE ROLE cd_usage LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO cd_usage;

SET LOCAL ROLE cd_owner;

CREATE TABLE usage_events (
  tenant_id text NOT NULL REFERENCES tenants (id),
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at bigint NOT NULL,
  ticket text NOT NULL,
  model text NOT NULL,
  input_tokens bigint NOT NULL CHECK (input_tokens >= 0),
  output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
  -- Estimate: tokens times the configured price table, or the provider's own reported cost.
  cost_usd numeric(14, 8) NOT NULL CHECK (cost_usd >= 0),
  trace_id text
);
CREATE INDEX usage_by_tenant ON usage_events (tenant_id, at);

ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usage_events USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
-- The operator's cost report reads every tenant. Inserts still have to match the transaction's tenant.
CREATE POLICY usage_report_all_tenants ON usage_events FOR SELECT TO cd_usage USING (true);

-- cd_usage can append and read usage rows and nothing else.
GRANT SELECT, INSERT ON usage_events TO cd_usage;

RESET ROLE;
