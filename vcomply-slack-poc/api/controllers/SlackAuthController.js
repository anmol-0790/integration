/**
 * SlackAuthController.js
 * =========================================================================
 * Route handlers for the two-tier Slack OAuth flow, now backed by
 * Postgres (via OrganizationRepository / UserRepository) instead of the
 * original in-memory MockDB.
 *
 *   PHASE 1 (Root/Admin, workspace-level, one-time):
 *     GET  /api/org/:orgId/status               -> getOrgStatus
 *     GET  /api/org/:orgId/connect              -> connectOrg
 *     GET  /api/org/:orgId/reconnect            -> reconnectOrg
 *     POST /api/org/:orgId/disconnect           -> disconnectOrg
 *     GET  /auth/slack/admin/callback           -> adminCallback
 *
 *   PHASE 2 (Regular user, identity-level, per-person):
 *     GET  /api/user/:userId/status             -> getUserStatus
 *     GET  /api/user/:userId/connect            -> connectUser
 *     GET  /api/user/:userId/reconnect          -> reconnectUser
 *     POST /api/user/:userId/disconnect         -> disconnectUser
 *     GET  /auth/slack/user/callback            -> userCallback
 *
 *   NOTIFICATIONS:
 *     POST /api/user/:userId/notification -> sendTestNotification
 *
 * NOTE ON SESSIONS: this POC simulates "who is logged into VComply" via
 * a `?userId=` query param / body field instead of building real
 * VComply session auth. In production, swap `req.query.userId` /
 * `req.body.userId` for `req.session.userId` (or whatever your
 * session/JWT middleware provides) and never trust a client-supplied
 * userId for actions that write data.
 * =========================================================================
 */

const crypto = require('crypto');
const OrganizationRepository = require('../services/OrganizationRepository');
const UserRepository = require('../services/UserRepository');
const SlackService = require('../services/SlackService');

async function startAdminOAuth(req, res, mode) {
  const orgId = req.params.orgId;
  const adminUserId = req.query.adminUserId;
  if (!orgId) return res.status(400).json({ error: 'Missing orgId' });

  try {
    const org = await OrganizationRepository.findById(orgId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    if (mode === 'connect' && org.slack_enabled) {
      return res.status(409).json({ error: 'Slack is already connected. Use reconnect.' });
    }
    if (mode === 'reconnect' && !org.slack_enabled) {
      return res.status(400).json({ error: 'Slack is not connected. Use connect.' });
    }

    const state = crypto.randomBytes(16).toString('hex');
    req.session.slackAdminOAuth = { state, orgId, adminUserId };

    return res.redirect(SlackService.buildAdminAuthorizeUrl(state));
  } catch (err) {
    console.error(`[startAdminOAuth:${mode}] DB error:`, err.message);
    return res.status(500).json({ error: 'Failed to start Slack installation' });
  }
}

async function startUserOAuth(req, res, mode) {
  const userId = req.params.userId;
  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  try {
    const user = await UserRepository.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const org = await OrganizationRepository.findById(user.org_id);
    if (!org || !org.slack_enabled) {
      return res.status(403).json({ error: 'Slack is not enabled for your organization yet. Ask your admin.' });
    }

    if (mode === 'connect' && user.slack_user_id) {
      return res.status(409).json({ error: 'Slack is already connected. Use reconnect.' });
    }
    if (mode === 'reconnect' && !user.slack_user_id) {
      return res.status(400).json({ error: 'Slack is not connected. Use connect.' });
    }

    const state = crypto.randomBytes(16).toString('hex');
    req.session.slackUserOAuth = { state, userId };

    return res.redirect(SlackService.buildUserAuthorizeUrl(state));
  } catch (err) {
    console.error(`[startUserOAuth:${mode}] DB error:`, err.message);
    return res.status(500).json({ error: 'Failed to start Slack sign-in' });
  }
}

module.exports = {

  // =======================================================================
  // PHASE 1 — ROOT / ADMIN: workspace installation status
  // =======================================================================
  getOrgStatus: async function (req, res) {
    try {
      const org = await OrganizationRepository.findById(req.params.orgId);
      if (!org) return res.status(404).json({ error: 'Organization not found' });

      return res.json({
        orgId: org.id,
        slackEnabled: org.slack_enabled,
        slackTeamName: org.slack_team_name || null
      });
    } catch (err) {
      console.error('[getOrgStatus] DB error:', err.message);
      return res.status(500).json({ error: 'Failed to load organization status' });
    }
  },

  // =======================================================================
  // PHASE 1 — ROOT / ADMIN: connect / reconnect (bot install OAuth)
  // =======================================================================
  connectOrg: function (req, res) {
    return startAdminOAuth(req, res, 'connect');
  },

  reconnectOrg: function (req, res) {
    return startAdminOAuth(req, res, 'reconnect');
  },

  // =======================================================================
  // PHASE 1 — ROOT / ADMIN: OAuth callback — exchange code, upsert BOT token
  // =======================================================================
  adminCallback: async function (req, res) {
    const { code, state, error } = req.query;

    if (error) {
      return res.status(400).send(`Slack authorization was denied or failed: ${error}`);
    }
    if (!code || !state) {
      return res.status(400).send('Missing code or state on admin callback');
    }

    const stashed = req.session.slackAdminOAuth;
    if (!stashed || stashed.state !== state) {
      return res.status(400).send('Invalid or expired OAuth state');
    }
    delete req.session.slackAdminOAuth;

    const { orgId, adminUserId } = stashed;

    try {
      // Exchange temporary code for the workspace BOT token.
      const { botAccessToken, teamId, teamName } =
        await SlackService.exchangeCodeForBotToken(code);

      // ---- THIS IS THE ROOT TOKEN WRITE PATH (Postgres upsert) --------
      await OrganizationRepository.upsertSlackInstall(orgId, {
        slackTeamId: teamId,
        slackTeamName: teamName,
        botAccessToken,             // <-- xoxb-... persisted, org-wide
        installedByUserId: adminUserId
      });
      // --------------------------------------------------------------------

      return res.redirect(`/admin-dashboard.html?orgId=${orgId}&connected=true`);
    } catch (err) {
      console.error('[adminCallback] Slack install failed:', err.message);
      return res.status(500).send('Failed to complete Slack workspace installation.');
    }
  },

  // =======================================================================
  // PHASE 1 — ROOT / ADMIN: disconnect workspace install
  // =======================================================================
  disconnectOrg: async function (req, res) {
    try {
      const org = await OrganizationRepository.findById(req.params.orgId);
      if (!org) return res.status(404).json({ success: false, error: 'Organization not found' });

      if (!org.slack_enabled && !org.bot_access_token) {
        return res.status(400).json({
          success: false,
          error: 'Slack is not active for this organization.'
        });
      }

      if (org.bot_access_token) {
        try {
          await SlackService.revokeToken(org.bot_access_token);
        } catch (revokeErr) {
          // Local disconnect still proceeds — token may already be invalid.
          console.error('[disconnectOrg] auth.revoke failed:', revokeErr.message);
        }
      }

      const unlinked = await UserRepository.unlinkAllForOrg(org.id);
      await OrganizationRepository.clearSlackInstall(org.id);

      return res.json({
        success: true,
        orgId: org.id,
        slackEnabled: false,
        unlinkedUsers: unlinked
      });
    } catch (err) {
      console.error('[disconnectOrg] failed:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to disconnect Slack for this organization.' });
    }
  },

  // =======================================================================
  // PHASE 2 — REGULAR USER: per-user link status
  // =======================================================================
  getUserStatus: async function (req, res) {
    try {
      const status = await UserRepository.getSlackStatusForUser(req.params.userId);
      if (!status) return res.status(404).json({ error: 'User not found' });

      return res.json({
        userId: status.userId,
        orgSlackEnabled: status.orgSlackEnabled,   // gates the "Connect" button
        slackLinked: status.slackLinked,
        slackEmail: status.slackEmail
        // orgBotAccessToken is deliberately NOT included in the response.
      });
    } catch (err) {
      console.error('[getUserStatus] DB error:', err.message);
      return res.status(500).json({ error: 'Failed to load user status' });
    }
  },

  // =======================================================================
  // PHASE 2 — REGULAR USER: connect / reconnect (Sign in with Slack)
  // =======================================================================
  connectUser: function (req, res) {
    return startUserOAuth(req, res, 'connect');
  },

  reconnectUser: function (req, res) {
    return startUserOAuth(req, res, 'reconnect');
  },

  // =======================================================================
  // PHASE 2 — REGULAR USER: OAuth callback — map identity + send welcome DM
  // =======================================================================
  userCallback: async function (req, res) {
    const { code, state, error } = req.query;

    if (error) {
      return res.status(400).send(`Slack sign-in was denied or failed: ${error}`);
    }
    if (!code || !state) {
      return res.status(400).send('Missing code or state on user callback');
    }

    const stashed = req.session.slackUserOAuth;
    if (!stashed || stashed.state !== state) {
      return res.status(400).send('Invalid or expired OAuth state');
    }
    delete req.session.slackUserOAuth;

    const { userId } = stashed;

    try {
      const vcomplyUser = await UserRepository.findById(userId);
      if (!vcomplyUser) return res.status(404).send('VComply user not found in session');

      // Exchange code for the user's Slack identity (their own token +
      // email), fetched via openid.connect.userInfo. Uses the USER's
      // token, never the bot token.
      const { slackUserId, slackEmail } =
        await SlackService.exchangeCodeForUserIdentity(code);

      if (slackEmail && slackEmail.toLowerCase() !== vcomplyUser.email.toLowerCase()) {
        console.warn(
          `[userCallback] Slack email (${slackEmail}) does not match VComply account email (${vcomplyUser.email}) — linking anyway for POC purposes.`
        );
      }

      // ---- THIS IS THE PER-USER MAPPING WRITE PATH (Postgres) ----------
      await UserRepository.linkSlackIdentity(userId, { slackUserId, slackEmail });
      // --------------------------------------------------------------------

      // Use the ORG'S BOT TOKEN (from Phase 1) to DM this specific user.
      const org = await OrganizationRepository.findById(vcomplyUser.org_id);
      if (org && org.bot_access_token) {
        try {
          await SlackService.sendDirectMessage(
            org.bot_access_token,        // <-- root/bot token, read-only here
            slackUserId,                 // <-- this specific user's Slack ID
            'Welcome to VComply! Your account has been successfully linked.'
          );
        } catch (dmErr) {
          // Don't fail the whole linking flow if the DM send fails —
          // log it and let the user see success in the UI regardless.
          console.error('[userCallback] Welcome DM failed to send:', dmErr.message);
        }
      }

      return res.redirect(`/user-profile.html?userId=${userId}&linked=true`);
    } catch (err) {
      if (err instanceof UserRepository.SlackIdentityAlreadyLinkedError) {
        return res.status(409).send(err.message);
      }
      console.error('[userCallback] Slack identity exchange failed:', err.message);
      return res.status(500).send('Failed to link your Slack account.');
    }
  },

  // =======================================================================
  // PHASE 2 — REGULAR USER: disconnect identity link
  // =======================================================================
  disconnectUser: async function (req, res) {
    try {
      const user = await UserRepository.findById(req.params.userId);
      if (!user) return res.status(404).json({ success: false, error: 'User not found' });

      if (!user.slack_user_id) {
        return res.status(400).json({
          success: false,
          error: 'This user has not linked their Slack account yet.'
        });
      }

      await UserRepository.unlinkSlackIdentity(user.id);

      return res.json({
        success: true,
        userId: user.id,
        slackLinked: false
      });
    } catch (err) {
      console.error('[disconnectUser] failed:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to disconnect Slack for this user.' });
    }
  },

  // =======================================================================
  // NOTIFICATIONS — send a sample "Policy Review Required" Block Kit
  // message to a linked user, using the org's bot token.
  // =======================================================================
  sendTestNotification: async function (req, res) {
    const userId = req.params.userId || (req.body && req.body.userId);
    if (!userId) {
      return res.status(400).json({ success: false, error: 'Missing userId' });
    }

    try {
      const status = await UserRepository.getSlackStatusForUser(userId);
      if (!status) {
        return res.status(404).json({ success: false, error: 'User not found' });
      }
      if (!status.slackLinked || !status.slackUserId) {
        return res.status(400).json({
          success: false,
          error: 'This user has not linked their Slack account yet.'
        });
      }
      if (!status.orgBotAccessToken) {
        return res.status(400).json({
          success: false,
          error: 'Slack is not active for this organization.'
        });
      }

      const appBaseUrl = process.env.APP_BASE_URL || 'http://localhost:1337';
      const blocks = SlackService.buildPolicyReviewNotification({
        policyTitle: 'Data Retention Policy v3.2',
        description: 'Your review and sign-off is required ahead of the upcoming compliance audit.',
        dueDate: 'August 20, 2026',
        actionUrl: `${appBaseUrl}/policies/data-retention-v3-2`
      });

      await SlackService.sendBlockMessage(status.orgBotAccessToken, status.slackUserId, {
        text: 'Policy Review Required: Data Retention Policy v3.2', // fallback/preview text
        blocks
      });

      return res.json({ success: true, message: 'Test notification sent to Slack.' });
    } catch (err) {
      console.error('[sendTestNotification] failed:', err.message);
      return res.status(502).json({
        success: false,
        error: 'Failed to send the Slack notification. Please try again.'
      });
    }
  }
};
