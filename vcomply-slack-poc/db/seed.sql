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
  ('user_102', 'org_001', 'UI2 Tester', 'ui2@v-comply.com')
ON CONFLICT (id) DO NOTHING;

-- Optional: pre-link Slack identities for local multi-user notification tests
-- (skip OAuth). Safe to re-run.
UPDATE users
SET slack_user_id = 'U4M6R2VSL',
    slack_email = 'anmol@acme.com',
    slack_linked_at = COALESCE(slack_linked_at, now()),
    updated_at = now()
WHERE id = 'user_101' AND slack_user_id IS NULL;

UPDATE users
SET slack_user_id = 'U02DKS7FZM1',
    slack_email = 'ui2@v-comply.com',
    slack_linked_at = COALESCE(slack_linked_at, now()),
    updated_at = now()
WHERE id = 'user_102' AND slack_user_id IS NULL;
