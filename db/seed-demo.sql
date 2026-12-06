-- Demo data for two tenants. Run by `npm run db:seed` as the privileged role, never by the application.
INSERT INTO tenants (id) VALUES ('acme'), ('globex') ON CONFLICT DO NOTHING;
INSERT INTO tickets (tenant_id, id, customer) VALUES
  ('acme', 'T-1001', 'C-1001'), ('acme', 'T-1002', 'C-1002'), ('globex', 'T-2001', 'C-2001')
  ON CONFLICT DO NOTHING;
INSERT INTO accounts (tenant_id, id) VALUES ('acme', 'C-1001'), ('acme', 'C-1002'), ('globex', 'C-2001')
  ON CONFLICT DO NOTHING;
INSERT INTO orders (tenant_id, id, ticket, amount_cents) VALUES
  ('acme', 'O-1001', 'T-1001', 4900), ('acme', 'O-1002', 'T-1002', 2500), ('globex', 'O-2001', 'T-2001', 7700)
  ON CONFLICT DO NOTHING;
