/**
 * SlackService.js
 * =========================================================================
 * Thin wrapper around the Slack Web API endpoints this POC needs.
 * Keeping all raw HTTP calls to Slack in one file makes it obvious
 * where "root/bot" calls vs "per-user" calls happen.
 * =========================================================================
 */

const axios = require('axios');

const SLACK_CLIENT_ID = process.env.SLACK_CLIENT_ID;
const SLACK_CLIENT_SECRET = process.env.SLACK_CLIENT_SECRET;
const APP_BASE_URL = process.env.APP_BASE_URL || 'http://localhost:1337';

module.exports = {

  /**
   * Build the Slack "Add to Slack" authorize URL for the ROOT/ADMIN
   * install (Phase 1). Uses BOT scopes -> `scope` param.
   */
  buildAdminAuthorizeUrl: function (state) {
    const redirectUri = `${APP_BASE_URL}/auth/slack/admin/callback`;
    const botScopes = [
      'commands',
      'chat:write',
      'im:write',           // required for conversations.open (DMs)
      'channels:read',
      'users:read',
      'users:read.email'
    ].join(',');

    const params = new URLSearchParams({
      client_id: SLACK_CLIENT_ID,
      scope: botScopes,          // <-- BOT scopes (workspace-level)
      redirect_uri: redirectUri,
      state
    });

    return `https://slack.com/oauth/v2/authorize?${params.toString()}`;
  },

  /**
   * Build the Slack "Sign in with Slack" authorize URL for the REGULAR
   * USER identity link (Phase 2). Uses USER scopes -> `user_scope` param
   * (NOT `scope`, which is for bot scopes). This is what makes it a
   * separate, per-person consent screen distinct from Phase 1.
   */
  buildUserAuthorizeUrl: function (state) {
    const redirectUri = `${APP_BASE_URL}/auth/slack/user/callback`;
    const userScopes = ['openid', 'email', 'profile'].join(',');

    const params = new URLSearchParams({
      client_id: SLACK_CLIENT_ID,
      user_scope: userScopes,    // <-- USER scopes (identity-level)
      redirect_uri: redirectUri,
      state
    });

    return `https://slack.com/oauth/v2/authorize?${params.toString()}`;
  },

  /**
   * PHASE 1: Exchange the admin's temporary `code` for a BOT token.
   * Response shape (relevant fields):
   *   { ok, access_token (xoxb-...), team: { id, name }, ... }
   */
  exchangeCodeForBotToken: async function (code) {
    const redirectUri = `${APP_BASE_URL}/auth/slack/admin/callback`;
    const resp = await axios.post(
      'https://slack.com/api/oauth.v2.access',
      new URLSearchParams({
        client_id: SLACK_CLIENT_ID,
        client_secret: SLACK_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    if (!resp.data.ok) {
      throw new Error(`Slack bot token exchange failed: ${resp.data.error}`);
    }

    return {
      botAccessToken: resp.data.access_token,   // xoxb-...
      teamId: resp.data.team.id,
      teamName: resp.data.team.name
    };
  },

  /**
   * PHASE 2: Exchange the regular user's temporary `code` for a USER
   * token + OpenID identity. Because we requested `user_scope` (not
   * `scope`), Slack returns the user grant under `authed_user`.
   */
  exchangeCodeForUserIdentity: async function (code) {
    const redirectUri = `${APP_BASE_URL}/auth/slack/user/callback`;
    const resp = await axios.post(
      'https://slack.com/api/oauth.v2.access',
      new URLSearchParams({
        client_id: SLACK_CLIENT_ID,
        client_secret: SLACK_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    if (!resp.data.ok) {
      throw new Error(`Slack user identity exchange failed: ${resp.data.error}`);
    }

    const authedUser = resp.data.authed_user || {};

    // Pull the verified email + Slack user id via the OpenID userinfo
    // endpoint using the user's own access token (not the bot token).
    const userInfoResp = await axios.get(
      'https://slack.com/api/openid.connect.userInfo',
      { headers: { Authorization: `Bearer ${authedUser.access_token}` } }
    );

    if (!userInfoResp.data.ok && userInfoResp.data.ok !== undefined) {
      throw new Error('Failed to fetch Slack OpenID user info');
    }

    return {
      slackUserId: authedUser.id || userInfoResp.data.sub,
      slackTeamId: resp.data.team ? resp.data.team.id : undefined,
      slackEmail: userInfoResp.data.email
    };
  },

  /**
   * Send a plain-text Slack DM using the ORG's BOT token (root token,
   * saved in Phase 1) to a specific slackUserId (mapped in Phase 2).
   * Two calls: open (or reuse) a DM channel, then post the message.
   */
  sendDirectMessage: async function (botAccessToken, slackUserId, text) {
    return this.sendBlockMessage(botAccessToken, slackUserId, { text });
  },

  /**
   * General-purpose send: opens (or reuses) a DM channel with
   * slackUserId using the org's bot token, then posts either a plain
   * `text` message or a rich `blocks` (Block Kit) payload.
   *
   * `text` is always sent as the top-level fallback string — Slack
   * requires it for notification previews/accessibility even when
   * `blocks` is present.
   */
  sendBlockMessage: async function (botAccessToken, slackUserId, { text, blocks }) {
    const openResp = await axios.post(
      'https://slack.com/api/conversations.open',
      { users: slackUserId },
      { headers: {
          Authorization: `Bearer ${botAccessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!openResp.data.ok) {
      const needed = openResp.data.needed ? ` (needed: ${openResp.data.needed})` : '';
      throw new Error(`conversations.open failed: ${openResp.data.error}${needed}`);
    }

    const channelId = openResp.data.channel.id;

    const payload = { channel: channelId, text };
    if (blocks) payload.blocks = blocks;

    const postResp = await axios.post(
      'https://slack.com/api/chat.postMessage',
      payload,
      { headers: {
          Authorization: `Bearer ${botAccessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!postResp.data.ok) {
      const needed = postResp.data.needed ? ` (needed: ${postResp.data.needed})` : '';
      throw new Error(`chat.postMessage failed: ${postResp.data.error}${needed}`);
    }

    return postResp.data;
  },

  /**
   * Best-effort revoke of a bot (or user) token via auth.revoke.
   * Disconnect still succeeds locally if Slack rejects the call.
   */
  revokeToken: async function (token) {
    if (!token) return { ok: true, skipped: true };

    const resp = await axios.post(
      'https://slack.com/api/auth.revoke',
      new URLSearchParams({ token }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    if (!resp.data.ok) {
      throw new Error(`auth.revoke failed: ${resp.data.error || 'unknown_error'}`);
    }

    return resp.data;
  },

  /**
   * Builds a Block Kit payload for a realistic VComply compliance
   * notification: a "Policy Review Required" card with title,
   * description, a due-date field, and a primary button deep-linking
   * back into the app.
   */
  buildPolicyReviewNotification: function ({ policyTitle, description, dueDate, actionUrl }) {
    return [
      {
        type: 'header',
        text: { type: 'plain_text', text: '📋 Policy Review Required', emoji: true }
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*${policyTitle}*\n${description}` }
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Due Date:*\n${dueDate}` },
          { type: 'mrkdwn', text: '*Status:*\n:red_circle: Action Required' }
        ]
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Review Policy', emoji: true },
            style: 'primary',
            url: actionUrl,
            action_id: 'vcomply_review_policy_click'
          }
        ]
      },
      {
        type: 'context',
        elements: [
          { type: 'mrkdwn', text: 'Sent from VComply Compliance Platform' }
        ]
      }
    ];
  }
};
