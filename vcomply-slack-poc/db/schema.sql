-- =========================================================================
-- schema.sql
-- =========================================================================
-- Migration for the VComply <-> Slack two-tier OAuth integration.
--
-- Run with:  psql "$DATABASE_URL" -f db/schema.sql
-- or:        node db/migrate.js
--
-- Design notes:
--   - `organizations` holds the ROOT/ADMIN Slack install state — one row
--     per VComply org, one bot_access_token shared by everyone in it.
--   - `is_authenticated` distinguishes a real VComply org (TRUE, including
--     Flow A installs) from a Slack-first pending placeholder (FALSE)
--     created when the app is installed from Slack before anyone logs in.
--   - `users` is assumed to already exist in the real VComply schema;
--     this migration ADDS the three Slack identity columns to it rather
--     than creating a separate mapping table, per the per-user link
--     requirement. A UNIQUE constraint on slack_user_id prevents the same
--     Slack account from being linked to two different VComply users.
--   - Every column that holds a Slack secret (bot_access_token) is TEXT
--     and should be encrypted at the application layer (e.g. KMS/Vault)
--     before INSERT in a real production deployment — this migration
--     only establishes the column, not the encryption.
-- =========================================================================

BEGIN;

-- -------------------------------------------------------------------------
-- organizations — PHASE 1 (root/admin) state
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS organizations (
  id                          VARCHAR(64)  PRIMARY KEY,
  name                        VARCHAR(255) NOT NULL,
  slack_enabled               BOOLEAN      NOT NULL DEFAULT FALSE,
  is_authenticated            BOOLEAN      NOT NULL DEFAULT TRUE,  -- FALSE = Slack-first pending
  slack_team_id               VARCHAR(32)  UNIQUE,
  slack_team_name             VARCHAR(255),
  bot_access_token            TEXT,                 -- xoxb-... (encrypt at rest in prod)
  slack_installed_by_user_id  VARCHAR(64),
  slack_installed_at          TIMESTAMPTZ,
  created_at                  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Idempotent for databases created before Flow B: existing VComply orgs
-- default to authenticated so Flow A is unchanged.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS is_authenticated BOOLEAN NOT NULL DEFAULT TRUE;

-- -------------------------------------------------------------------------
-- users — assumed to already exist in the real VComply DB. Created here
-- only so this POC schema is self-contained and runnable standalone.
-- If you're merging this into the real schema, skip CREATE TABLE and
-- run only the ALTER TABLE block below against your existing users table.
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id      VARCHAR(64)  PRIMARY KEY,
  org_id  VARCHAR(64)  NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name    VARCHAR(255) NOT NULL,
  email   VARCHAR(255) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -------------------------------------------------------------------------
-- PHASE 2 (regular user) identity link columns on users.
-- Run this block standalone against a pre-existing users table:
-- -------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS slack_user_id   VARCHAR(32) UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS slack_email     VARCHAR(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS slack_linked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_org_id ON users(org_id);

COMMIT;
