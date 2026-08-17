/**
 * UserRepository.js
 * =========================================================================
 * All data access for `users` (PHASE 2 / per-user Slack identity link).
 *
 * Same injection-safety rule as OrganizationRepository.js: every value
 * goes in via the `pool.query(text, [values])` parameter array, never
 * string-concatenated. See that file's header comment for detail.
 * =========================================================================
 */

const pool = require('../../db/pool');

// Postgres unique_violation error code — thrown when a Slack account is
// already linked to a different VComply user (slack_user_id UNIQUE).
const PG_UNIQUE_VIOLATION = '23505';

class SlackIdentityAlreadyLinkedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SlackIdentityAlreadyLinkedError';
  }
}

module.exports = {

  SlackIdentityAlreadyLinkedError,

  /**
   * Fetch a single user by id, or null.
   */
  findById: async function (userId) {
    const { rows } = await pool.query(
      `SELECT id, org_id, name, email, slack_user_id, slack_email, slack_linked_at
       FROM users
       WHERE id = $1`,
      [userId]
    );
    return rows[0] || null;
  },

  /**
   * Lookup by email (Flow B mock VComply login). Case-insensitive.
   */
  findByEmail: async function (email) {
    if (!email) return null;
    const { rows } = await pool.query(
      `SELECT id, org_id, name, email, slack_user_id, slack_email, slack_linked_at
       FROM users
       WHERE lower(email) = lower($1)`,
      [email]
    );
    return rows[0] || null;
  },

  /**
   * Lookup by Slack user id — used to skip Connect DMs for already-linked users.
   */
  findBySlackUserId: async function (slackUserId) {
    if (!slackUserId) return null;
    const { rows } = await pool.query(
      `SELECT id, org_id, name, email, slack_user_id, slack_email, slack_linked_at
       FROM users
       WHERE slack_user_id = $1`,
      [slackUserId]
    );
    return rows[0] || null;
  },

  /**
   * PHASE 2 write path: persist the Slack identity mapping for this user.
   * Throws SlackIdentityAlreadyLinkedError if that Slack account is
   * already mapped to a different VComply user (unique constraint).
   */
  linkSlackIdentity: async function (userId, { slackUserId, slackEmail }) {
    try {
      const { rows } = await pool.query(
        `UPDATE users
         SET slack_user_id   = $2,
             slack_email     = $3,
             slack_linked_at = now(),
             updated_at      = now()
         WHERE id = $1
         RETURNING id, slack_user_id, slack_email, slack_linked_at`,
        [userId, slackUserId, slackEmail]
      );
      if (!rows[0]) throw new Error(`User ${userId} not found for Slack link`);
      return rows[0];
    } catch (err) {
      if (err.code === PG_UNIQUE_VIOLATION) {
        throw new SlackIdentityAlreadyLinkedError(
          'This Slack account is already linked to a different VComply user.'
        );
      }
      throw err;
    }
  },

  /**
   * Disconnect write path: clear this user's Slack identity mapping.
   */
  unlinkSlackIdentity: async function (userId) {
    const { rows } = await pool.query(
      `UPDATE users
       SET slack_user_id   = NULL,
           slack_email     = NULL,
           slack_linked_at = NULL,
           updated_at      = now()
       WHERE id = $1
       RETURNING id, slack_user_id, slack_email, slack_linked_at`,
      [userId]
    );
    return rows[0] || null;
  },

  /**
   * Org-level disconnect: clear Slack identity for every user in the org
   * so Phase 2 links do not outlive a workspace uninstall.
   */
  unlinkAllForOrg: async function (orgId) {
    const { rowCount } = await pool.query(
      `UPDATE users
       SET slack_user_id   = NULL,
           slack_email     = NULL,
           slack_linked_at = NULL,
           updated_at      = now()
       WHERE org_id = $1
         AND slack_user_id IS NOT NULL`,
      [orgId]
    );
    return rowCount;
  },

  /**
   * Combined lookup used by the user-profile status endpoint: whether
   * the user's org has Slack enabled (gates the "Connect" button) and
   * whether this specific user has already linked their identity.
   * Single JOIN query rather than two round trips.
   */
  getSlackStatusForUser: async function (userId) {
    const { rows } = await pool.query(
      `SELECT u.id                AS user_id,
              u.slack_user_id     AS slack_user_id,
              u.slack_email       AS slack_email,
              o.slack_enabled     AS org_slack_enabled,
              o.bot_access_token  AS org_bot_access_token
       FROM users u
       JOIN organizations o ON o.id = u.org_id
       WHERE u.id = $1`,
      [userId]
    );
    if (!rows[0]) return null;

    const row = rows[0];
    return {
      userId: row.user_id,
      orgSlackEnabled: row.org_slack_enabled,
      slackLinked: !!row.slack_user_id,
      slackUserId: row.slack_user_id,
      slackEmail: row.slack_email,
      // Included only for internal use (e.g. sending notifications) —
      // controllers must NOT echo this back in an HTTP response body.
      orgBotAccessToken: row.org_bot_access_token
    };
  }
};
