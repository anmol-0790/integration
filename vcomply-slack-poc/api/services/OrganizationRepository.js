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
 * =========================================================================
 */

const pool = require('../../db/pool');

module.exports = {

  /**
   * Fetch a single organization by id, or null if it doesn't exist.
   */
  findById: async function (orgId) {
    const { rows } = await pool.query(
      `SELECT id, name, slack_enabled, slack_team_id, slack_team_name,
              bot_access_token, slack_installed_by_user_id, slack_installed_at
       FROM organizations
       WHERE id = $1`,
      [orgId]
    );
    return rows[0] || null;
  },

  /**
   * PHASE 1 write path: persist the bot install for this org.
   * Uses INSERT ... ON CONFLICT so it's a true upsert — safe to call
   * whether the org row already exists or (edge case) doesn't yet.
   */
  upsertSlackInstall: async function (orgId, { orgNameFallback, slackTeamId, slackTeamName, botAccessToken, installedByUserId }) {
    const { rows } = await pool.query(
      `INSERT INTO organizations
         (id, name, slack_enabled, slack_team_id, slack_team_name,
          bot_access_token, slack_installed_by_user_id, slack_installed_at)
       VALUES ($1, $2, TRUE, $3, $4, $5, $6, now())
       ON CONFLICT (id) DO UPDATE SET
         slack_enabled              = TRUE,
         slack_team_id              = EXCLUDED.slack_team_id,
         slack_team_name            = EXCLUDED.slack_team_name,
         bot_access_token           = EXCLUDED.bot_access_token,
         slack_installed_by_user_id = EXCLUDED.slack_installed_by_user_id,
         slack_installed_at         = now(),
         updated_at                 = now()
       RETURNING id, slack_enabled, slack_team_id, slack_team_name`,
      [orgId, orgNameFallback || orgId, slackTeamId, slackTeamName, botAccessToken, installedByUserId]
    );
    return rows[0];
  },

  /**
   * Disconnect write path: clear Phase 1 install state for this org.
   * Leaves the organization row itself in place.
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
       RETURNING id, slack_enabled, slack_team_id, slack_team_name`,
      [orgId]
    );
    return rows[0] || null;
  }
};
