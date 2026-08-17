/**
 * OrganizationRepository.js
 * =========================================================================
 * All data access for `organizations` (PHASE 1 / root-admin state).
 *
 * SQL INJECTION NOTE: every query below uses `$1, $2, ...` placeholders
 * with values passed as a separate array argument to `pool.query(text,
 * values)`. The `pg` driver sends these as a parameterized statement at
 * the protocol level — user-controlled values (orgId, tokens, names) are
 * NEVER concatenated into the SQL string. Do not "optimize" this into
 * template-literal SQL.
 *
 * Flow B pending rows use id = 'pending_<slackTeamId>' and
 * is_authenticated = FALSE until an admin logs into VComply and we merge
 * the bot token onto the real organization row.
 * =========================================================================
 */

const pool = require('../../db/pool');

const ORG_COLUMNS = `id, name, slack_enabled, is_authenticated, slack_team_id, slack_team_name,
              bot_access_token, slack_installed_by_user_id, slack_installed_at`;

class SlackWorkspaceAlreadyLinkedError extends Error {
  constructor(message) {
    super(message || 'This Slack workspace is already connected to another VComply organization.');
    this.name = 'SlackWorkspaceAlreadyLinkedError';
  }
}

class OrgAlreadyHasSlackError extends Error {
  constructor(message) {
    super(message || 'This VComply organization is already connected to a different Slack workspace.');
    this.name = 'OrgAlreadyHasSlackError';
  }
}

class SlackInstallNotFoundError extends Error {
  constructor(message) {
    super(message || 'No Slack installation found for this workspace.');
    this.name = 'SlackInstallNotFoundError';
  }
}

function pendingIdForTeam(slackTeamId) {
  return `pending_${slackTeamId}`;
}

function isPendingPlaceholder(org) {
  return !!org && org.is_authenticated === false && String(org.id).startsWith('pending_');
}

module.exports = {

  SlackWorkspaceAlreadyLinkedError,
  OrgAlreadyHasSlackError,
  SlackInstallNotFoundError,

  /**
   * Fetch a single organization by id, or null if it doesn't exist.
   */
  findById: async function (orgId) {
    const { rows } = await pool.query(
      `SELECT ${ORG_COLUMNS}
       FROM organizations
       WHERE id = $1`,
      [orgId]
    );
    return rows[0] || null;
  },

  /**
   * Lookup by Slack workspace id — used by Flow B (pending + linked).
   */
  findBySlackTeamId: async function (slackTeamId) {
    if (!slackTeamId) return null;
    const { rows } = await pool.query(
      `SELECT ${ORG_COLUMNS}
       FROM organizations
       WHERE slack_team_id = $1`,
      [slackTeamId]
    );
    return rows[0] || null;
  },

  /**
   * PHASE 1 write path (Flow A): persist the bot install for a known
   * VComply org. Uses INSERT ... ON CONFLICT so it's a true upsert.
   *
   * If a Slack-first pending placeholder already owns this team id, it
   * is removed first so the UNIQUE(slack_team_id) constraint does not
   * break Flow A.
   */
  upsertSlackInstall: async function (orgId, { orgNameFallback, slackTeamId, slackTeamName, botAccessToken, installedByUserId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (slackTeamId) {
        await client.query(
          `DELETE FROM organizations
           WHERE slack_team_id = $1
             AND id <> $2
             AND is_authenticated = FALSE
             AND id LIKE 'pending_%'`,
          [slackTeamId, orgId]
        );
      }

      const { rows } = await client.query(
        `INSERT INTO organizations
           (id, name, slack_enabled, is_authenticated, slack_team_id, slack_team_name,
            bot_access_token, slack_installed_by_user_id, slack_installed_at)
         VALUES ($1, $2, TRUE, TRUE, $3, $4, $5, $6, now())
         ON CONFLICT (id) DO UPDATE SET
           slack_enabled              = TRUE,
           is_authenticated           = TRUE,
           slack_team_id              = EXCLUDED.slack_team_id,
           slack_team_name            = EXCLUDED.slack_team_name,
           bot_access_token           = EXCLUDED.bot_access_token,
           slack_installed_by_user_id = EXCLUDED.slack_installed_by_user_id,
           slack_installed_at         = now(),
           updated_at                 = now()
         RETURNING id, slack_enabled, is_authenticated, slack_team_id, slack_team_name`,
        [orgId, orgNameFallback || orgId, slackTeamId, slackTeamName, botAccessToken, installedByUserId]
      );

      await client.query('COMMIT');
      return rows[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * FLOW B write path: Slack app installed before any VComply login.
   * Creates (or refreshes) a pending placeholder row keyed by team id.
   * If this team is already bound to a real org, only the bot token is
   * refreshed — is_authenticated stays TRUE (reinstall).
   */
  upsertPendingSlackInstall: async function ({ slackTeamId, slackTeamName, botAccessToken }) {
    const existing = await this.findBySlackTeamId(slackTeamId);
    if (existing) {
      const { rows } = await pool.query(
        `UPDATE organizations
         SET bot_access_token   = $2,
             slack_team_name    = COALESCE($3, slack_team_name),
             slack_installed_at = now(),
             updated_at         = now()
         WHERE slack_team_id = $1
         RETURNING ${ORG_COLUMNS}`,
        [slackTeamId, botAccessToken, slackTeamName || null]
      );
      return rows[0];
    }

    const pendingId = pendingIdForTeam(slackTeamId);
    const { rows } = await pool.query(
      `INSERT INTO organizations
         (id, name, slack_enabled, is_authenticated, slack_team_id, slack_team_name,
          bot_access_token, slack_installed_at)
       VALUES ($1, $2, FALSE, FALSE, $3, $4, $5, now())
       RETURNING ${ORG_COLUMNS}`,
      [pendingId, slackTeamName || pendingId, slackTeamId, slackTeamName || null, botAccessToken]
    );
    return rows[0];
  },

  /**
   * FLOW B complete: bind a pending (or already-installed) Slack workspace
   * to the authenticated VComply organization. Moves bot token + team id
   * onto the real org, sets slack_enabled + is_authenticated, and deletes
   * the pending_* placeholder if one was used.
   */
  authenticatePendingInstall: async function (slackTeamId, vcomplyOrgId) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows: pendingRows } = await client.query(
        `SELECT ${ORG_COLUMNS}
         FROM organizations
         WHERE slack_team_id = $1
         FOR UPDATE`,
        [slackTeamId]
      );
      const pending = pendingRows[0];
      if (!pending) {
        throw new SlackInstallNotFoundError();
      }

      const { rows: targetRows } = await client.query(
        `SELECT ${ORG_COLUMNS}
         FROM organizations
         WHERE id = $1
         FOR UPDATE`,
        [vcomplyOrgId]
      );
      const target = targetRows[0];
      if (!target) {
        const err = new Error(`VComply organization ${vcomplyOrgId} not found`);
        err.code = 'ORG_NOT_FOUND';
        throw err;
      }

      if (pending.is_authenticated && pending.id !== vcomplyOrgId) {
        throw new SlackWorkspaceAlreadyLinkedError();
      }

      if (target.slack_team_id && target.slack_team_id !== slackTeamId) {
        throw new OrgAlreadyHasSlackError();
      }

      if (pending.id === vcomplyOrgId) {
        await client.query(
          `UPDATE organizations
           SET slack_enabled    = TRUE,
               is_authenticated = TRUE,
               updated_at       = now()
           WHERE id = $1`,
          [vcomplyOrgId]
        );
      } else {
        // Free UNIQUE(slack_team_id) on the placeholder before writing it
        // onto the real org.
        await client.query(
          `UPDATE organizations
           SET slack_team_id     = NULL,
               bot_access_token  = NULL,
               slack_enabled     = FALSE,
               updated_at        = now()
           WHERE id = $1`,
          [pending.id]
        );

        await client.query(
          `UPDATE organizations
           SET slack_enabled              = TRUE,
               is_authenticated           = TRUE,
               slack_team_id              = $2,
               slack_team_name            = $3,
               bot_access_token           = $4,
               slack_installed_at         = COALESCE($5, now()),
               updated_at                 = now()
           WHERE id = $1`,
          [
            vcomplyOrgId,
            slackTeamId,
            pending.slack_team_name,
            pending.bot_access_token,
            pending.slack_installed_at
          ]
        );

        if (isPendingPlaceholder(pending)) {
          await client.query(
            `DELETE FROM organizations WHERE id = $1`,
            [pending.id]
          );
        }
      }

      const { rows: updated } = await client.query(
        `SELECT id, slack_enabled, is_authenticated, slack_team_id, slack_team_name
         FROM organizations
         WHERE id = $1`,
        [vcomplyOrgId]
      );

      await client.query('COMMIT');
      return updated[0];
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Disconnect write path: clear Phase 1 install state for this org.
   * Leaves the organization row itself in place. is_authenticated stays
   * TRUE — this is still a real VComply org, just without Slack.
   */
  clearSlackInstall: async function (orgId) {
    const { rows } = await pool.query(
      `UPDATE organizations
       SET slack_enabled              = FALSE,
           slack_team_id              = NULL,
           slack_team_name            = NULL,
           bot_access_token           = NULL,
           slack_installed_by_user_id = NULL,
           slack_installed_at         = NULL,
           updated_at                 = now()
       WHERE id = $1
       RETURNING id, slack_enabled, is_authenticated, slack_team_id, slack_team_name`,
      [orgId]
    );
    return rows[0] || null;
  }
};
