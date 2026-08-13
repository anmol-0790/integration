-- =========================================================================
-- seed.sql — sample data matching the original POC's mock objects, so
-- the UI pages work out of the box after migrating.
-- Run with: psql "$DATABASE_URL" -f db/seed.sql
-- =========================================================================

INSERT INTO organizations (id, name, slack_enabled)
VALUES ('org_001', 'Acme Corp', FALSE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, org_id, name, email)
VALUES
  ('user_101', 'org_001', 'Anmol Kumar', 'anmol@acme.com'),
  ('user_102', 'org_001', 'Priya Sharma', 'priya@acme.com')
ON CONFLICT (id) DO NOTHING;
