/**
 * SlackAuthController.js
 * =========================================================================
 * Route handlers for the two-tier Slack OAuth flow, now backed by
 * Postgres (via OrganizationRepository / UserRepository) instead of the
 * original in-memory MockDB.
 *
 *   PHASE 1 / FLOW A (Root/Admin, started from VComply dashboard):
 *     GET  /api/org/:orgId/status               -> getOrgStatus
 *     GET  /api/org/:orgId/connect              -> connectOrg
 *     GET  /api/org/:orgId/reconnect            -> reconnectOrg
 *     POST /api/org/:orgId/disconnect           -> disconnectOrg
 *     GET  /auth/slack/admin/callback           -> adminCallback
 *
 *   FLOW B (Slack-first install, then VComply login to bind):
 *     GET  /auth/slack/admin/callback           -> adminCallback (no OAuth state)
 *     POST /slack/events                        -> slackEvents (app_home_opened)
 *     GET  /auth/slack/link-account             -> linkAccount
 *     POST /auth/vcomply/login                  -> vcomplyLogin   (POC mock)
 *     GET  /auth/slack/complete-link            -> completeLink
 *
 *   PHASE 2 (Regular user, identity-level, per-person):
 *     GET  /api/user/:userId/status             -> getUserStatus
 *     GET  /api/user/:userId/connect            -> connectUser
 *     GET  /api/user/:userId/reconnect          -> reconnectUser
 *     POST /api/user/:userId/disconnect         -> disconnectUser
 *     GET  /auth/slack/user/callback            -> userCallback
 *
 *   NOTIFICATIONS:
 *     POST /notifications/send -> sendNotification
 *
 * NOTE ON SESSIONS: this POC simulates "who is logged into VComply" via
 * a `?userId=` query param / body field instead of building real
 * VComply session auth. In production, swap `req.query.userId` /
 * `req.body.userId` for `req.session.userId` (or whatever your
 * session/JWT middleware provides) and never trust a client-supplied
 * userId for actions that write data. Flow B's completeLink already
 * reads `req.session.vcomplyUserId` / `req.session.vcomplyOrgId` —
 * wire those from real VComply auth after login.
 * =========================================================================
 */

const crypto = require('crypto');
const OrganizationRepository = require('../services/OrganizationRepository');
const UserRepository = require('../services/UserRepository');
const SlackService = require('../services/SlackService');
const SlackSigning = require('../services/SlackSigning');

const APP_BASE_URL = process.env.APP_BASE_URL || 'http://localhost:1337';

// Avoid spamming the authorize DM on every app_home_opened.
const authorizeDmSent = new Set();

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

function vcomplyLoginUrl(signedState) {
  const raw = process.env.VCOMPLY_LOGIN_URL || `${APP_BASE_URL}/vcomply-login.html`;
  const url = new URL(raw, APP_BASE_URL);
  if (signedState) url.searchParams.set('slack_link_state', signedState);
  return url.toString();
}

function readPendingSlackLink(req) {
  if (req.session && req.session.slackLinkPending) {
    return req.session.slackLinkPending;
  }
  const signed = (req.query && req.query.slack_link_state)
    || (req.body && req.body.slack_link_state);
  const parsed = SlackSigning.parseLinkState(signed);
  if (!parsed) return null;
  return { teamId: parsed.slackTeamId, slackUserId: parsed.slackUserId };
}

function fireLinkSuccessNotification({ botAccessToken, slackUserId, orgName }) {
  const blocks = SlackService.buildPolicyReviewNotification({
    policyTitle: 'Data Retention Policy v3.2',
    description: `Your ${orgName || 'organization'} is now linked to Slack. This is a test reminder to prove the data bridge is live.`,
    dueDate: 'August 20, 2026',
    actionUrl: `${APP_BASE_URL}/policies/data-retention-v3-2`
  });

  Promise.resolve()
    .then(() => SlackService.sendBlockMessage(botAccessToken, slackUserId, {
      text: 'Policy Review Required: Data Retention Policy v3.2',
      blocks
    }))
    .catch((err) => {
      console.error('[completeLink] test notification failed:', err.message);
    });
}

/**
 * Immediately after a Slack install/open: DM the installer AND publish
 * App Home with "Connect & Authenticate with VComply". Failures here
 * must not fail the OAuth/install itself.
 */
async function sendInstallAuthorizePrompts(botAccessToken, { slackUserId, teamId, teamName }) {
  if (!botAccessToken || !slackUserId || !teamId) {
    console.warn('[sendInstallAuthorizePrompts] skipped — missing token, user, or team', {
      hasToken: !!botAccessToken,
      slackUserId,
      teamId
    });
    return;
  }

  try {
    await SlackService.sendAuthorizeMessage(botAccessToken, { slackUserId, teamId, teamName });
    authorizeDmSent.add(`${teamId}:${slackUserId}`);
    console.log(`[sendInstallAuthorizePrompts] authorize DM sent to ${slackUserId}`);
  } catch (dmErr) {
    console.error('[sendInstallAuthorizePrompts] authorize DM failed:', dmErr.message);
  }

  try {
    await SlackService.publishAuthorizeAppHome(botAccessToken, slackUserId, { teamId, teamName });
    console.log(`[sendInstallAuthorizePrompts] App Home published for ${slackUserId}`);
  } catch (homeErr) {
    console.error('[sendInstallAuthorizePrompts] App Home publish failed:', homeErr.message);
  }
}

/**
 * FLOW B Step 1+2: Slack-initiated OAuth (no dashboard session). Persist
 * team + bot token as an unauthenticated pending org, then send the
 * authorize DM + App Home card to the installer.
 */
async function handleSlackFirstInstall(req, res, code) {
  try {
    const { botAccessToken, teamId, teamName, installerUserId } =
      await SlackService.exchangeCodeForBotToken(code);

    const pending = await OrganizationRepository.upsertPendingSlackInstall({
      slackTeamId: teamId,
      slackTeamName: teamName,
      botAccessToken
    });

    await sendInstallAuthorizePrompts(botAccessToken, {
      slackUserId: installerUserId,
      teamId,
      teamName: teamName || (pending && pending.slack_team_name)
    });

    const qs = new URLSearchParams({
      team: teamName || teamId,
      teamId,
      pending: pending && pending.is_authenticated ? 'false' : 'true'
    });
    return res.redirect(`/slack-install-pending.html?${qs.toString()}`);
  } catch (err) {
    console.error('[handleSlackFirstInstall] Slack install failed:', err.message);
    return res.status(500).send('Failed to complete Slack workspace installation.');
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
        isAuthenticated: org.is_authenticated !== false,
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
    if (!code) {
      return res.status(400).send('Missing code on admin callback');
    }

    const stashed = req.session && req.session.slackAdminOAuth;
    const isFlowA = !!(stashed && state && stashed.state === state);

    // Slack-initiated install (Add to Slack / Install from Slack) often
    // has no state, or a state we did not create. Treat that as Flow B
    // and still send the authorize DM — do not 400.
    if (!isFlowA) {
      return handleSlackFirstInstall(req, res, code);
    }

    delete req.session.slackAdminOAuth;
    const { orgId, adminUserId } = stashed;

    try {
      // Exchange temporary code for the workspace BOT token.
      const { botAccessToken, teamId, teamName, installerUserId } =
        await SlackService.exchangeCodeForBotToken(code);

      // ---- THIS IS THE ROOT TOKEN WRITE PATH (Postgres upsert) --------
      await OrganizationRepository.upsertSlackInstall(orgId, {
        slackTeamId: teamId,
        slackTeamName: teamName,
        botAccessToken,             // <-- xoxb-... persisted, org-wide
        installedByUserId: adminUserId
      });
      // --------------------------------------------------------------------

      // Same Connect & Authenticate DM as Flow B, so opening Slack after
      // a dashboard install still shows the button (App Home is easy to miss).
      let slackUserId = installerUserId;
      if (!slackUserId && adminUserId) {
        const admin = await UserRepository.findById(adminUserId);
        if (admin && admin.slack_user_id) slackUserId = admin.slack_user_id;
      }
      await sendInstallAuthorizePrompts(botAccessToken, {
        slackUserId,
        teamId,
        teamName
      });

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
  // FLOW B — send Connect & Authenticate DM to a specific Slack user (POC)
  // GET /auth/slack/send-connect?team_id=T...&user_id=U...
  // =======================================================================
  sendConnectPrompt: async function (req, res) {
    const teamId = req.query.team_id;
    const slackUserId = req.query.user_id;
    if (!teamId || !slackUserId) {
      return res.status(400).send('Missing team_id or user_id');
    }

    try {
      const org = await OrganizationRepository.findBySlackTeamId(teamId);
      if (!org || !org.bot_access_token) {
        return res.status(404).send('No Slack installation found for this workspace.');
      }

      const alreadyLinked = await UserRepository.findBySlackUserId(slackUserId);
      if (alreadyLinked) {
        return res.status(409).send(
          `Slack user ${slackUserId} is already linked to ${alreadyLinked.id}. Unlink first to retest Connect.`
        );
      }

      await sendInstallAuthorizePrompts(org.bot_access_token, {
        slackUserId,
        teamId,
        teamName: org.slack_team_name
      });

      return res.send(
        `Connect & Authenticate DM sent to ${slackUserId}. Check that user's Slack DMs with VComply Integration.`
      );
    } catch (err) {
      console.error('[sendConnectPrompt] failed:', err.message);
      return res.status(500).send('Failed to send Connect & Authenticate message.');
    }
  },

  // =======================================================================
  // FLOW B — Slack-first: button in welcome DM → stash context → VComply login
  // GET /auth/slack/link-account?team_id=T...&user_id=U...
  // =======================================================================
  linkAccount: async function (req, res) {
    const teamId = req.query.team_id;
    const slackUserId = req.query.user_id;
    if (!teamId || !slackUserId) {
      return res.status(400).send('Missing team_id or user_id');
    }

    try {
      const org = await OrganizationRepository.findBySlackTeamId(teamId);
      if (!org || !org.bot_access_token) {
        return res.status(404).send('No Slack installation found for this workspace. Install the VComply app in Slack first.');
      }

      req.session.slackLinkPending = { teamId, slackUserId };
      const signedState = SlackSigning.createLinkState({ slackUserId, slackTeamId: teamId });
      return res.redirect(vcomplyLoginUrl(signedState));
    } catch (err) {
      console.error('[linkAccount] failed:', err.message);
      return res.status(500).send('Failed to start VComply account linking.');
    }
  },

  // =======================================================================
  // FLOW B — POC VComply login (replace with real auth in production)
  // POST /auth/vcomply/login   { email, password, slack_link_state? }
  // =======================================================================
  vcomplyLogin: async function (req, res) {
    const email = (req.body && req.body.email) || '';
    const password = (req.body && req.body.password) || '';
    const slackLinkState = req.body && req.body.slack_link_state;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    try {
      const user = await UserRepository.findByEmail(email.trim());
      if (!user) {
        return res.status(401).json({ success: false, error: 'Invalid VComply credentials.' });
      }

      // POC only — any non-empty password is accepted. Production: verify hash.
      req.session.vcomplyUserId = user.id;
      req.session.vcomplyOrgId = user.org_id;

      const pending = readPendingSlackLink(req);
      if (pending && pending.teamId && pending.slackUserId) {
        req.session.slackLinkPending = {
          teamId: pending.teamId,
          slackUserId: pending.slackUserId
        };
        const state = slackLinkState || SlackSigning.createLinkState({
          slackUserId: pending.slackUserId,
          slackTeamId: pending.teamId
        });
        return res.json({
          success: true,
          redirect: `/auth/slack/complete-link?slack_link_state=${encodeURIComponent(state)}`
        });
      }

      return res.json({
        success: true,
        redirect: `/admin-dashboard.html?orgId=${encodeURIComponent(user.org_id)}`
      });
    } catch (err) {
      console.error('[vcomplyLogin] failed:', err.message);
      return res.status(500).json({ success: false, error: 'Login failed. Please try again.' });
    }
  },

  // =======================================================================
  // FLOW B — after VComply login: bind org + admin Slack id, then success UI
  // GET /auth/slack/complete-link
  // =======================================================================
  completeLink: async function (req, res) {
    const pending = readPendingSlackLink(req);
    const vcomplyUserId = req.session && req.session.vcomplyUserId;
    const vcomplyOrgId = req.session && req.session.vcomplyOrgId;

    if (!pending || !pending.teamId || !pending.slackUserId) {
      return res.status(400).send('No pending Slack link. Start from the button in Slack.');
    }
    if (!vcomplyUserId || !vcomplyOrgId) {
      const signedState = SlackSigning.createLinkState({
        slackUserId: pending.slackUserId,
        slackTeamId: pending.teamId
      });
      return res.redirect(vcomplyLoginUrl(signedState));
    }

    try {
      const user = await UserRepository.findById(vcomplyUserId);
      if (!user || user.org_id !== vcomplyOrgId) {
        return res.status(401).send('VComply session is invalid. Please log in again.');
      }

      await OrganizationRepository.authenticatePendingInstall(pending.teamId, vcomplyOrgId);
      await UserRepository.linkSlackIdentity(vcomplyUserId, {
        slackUserId: pending.slackUserId,
        slackEmail: user.email
      });

      const org = await OrganizationRepository.findById(vcomplyOrgId);
      if (req.session) delete req.session.slackLinkPending;

      if (org && org.bot_access_token) {
        fireLinkSuccessNotification({
          botAccessToken: org.bot_access_token,
          slackUserId: pending.slackUserId,
          orgName: org.name
        });
      }

      const qs = new URLSearchParams({
        teamId: pending.teamId,
        orgId: vcomplyOrgId,
        userId: vcomplyUserId
      });
      return res.redirect(`/slack-linked.html?${qs.toString()}`);
    } catch (err) {
      if (err instanceof UserRepository.SlackIdentityAlreadyLinkedError
          || err instanceof OrganizationRepository.SlackWorkspaceAlreadyLinkedError
          || err instanceof OrganizationRepository.OrgAlreadyHasSlackError
          || err instanceof OrganizationRepository.SlackInstallNotFoundError) {
        return res.status(409).send(err.message);
      }
      console.error('[completeLink] failed:', err.message);
      return res.status(500).send('Failed to link your Slack workspace to VComply.');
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
  // SLACK EVENTS — url_verification + app_home_opened (open app in Slack)
  // POST /slack/events
  // =======================================================================
  slackEvents: async function (req, res) {
    const body = req.body || {};

    if (body.type === 'url_verification') {
      return res.json({ challenge: body.challenge });
    }

    if (process.env.SLACK_SIGNING_SECRET && !SlackSigning.verifySlackRequest(req)) {
      return res.status(401).send('Invalid Slack signature');
    }

    // Ack immediately — Slack retries if we wait on DM / views.publish.
    res.status(200).send();

    const event = body.event;
    if (!event || event.type !== 'app_home_opened') return;

    const teamId = body.team_id;
    const slackUserId = event.user;
    if (!teamId || !slackUserId) return;

    try {
      const org = await OrganizationRepository.findBySlackTeamId(teamId);
      if (!org || !org.bot_access_token) return;

      try {
        await SlackService.publishAuthorizeAppHome(org.bot_access_token, slackUserId, {
          teamId,
          teamName: org.slack_team_name
        });
      } catch (homeErr) {
        console.error('[slackEvents] App Home publish failed:', homeErr.message);
      }

      // Only prompt unlinked Slack users — already-linked members skip the DM.
      const linked = await UserRepository.findBySlackUserId(slackUserId);
      if (linked) return;

      const dmKey = `${teamId}:${slackUserId}`;
      if (authorizeDmSent.has(dmKey)) return;
      authorizeDmSent.add(dmKey);
      await SlackService.sendAuthorizeMessage(org.bot_access_token, {
        slackUserId,
        teamId,
        teamName: org.slack_team_name
      });
    } catch (err) {
      console.error('[slackEvents] app_home_opened failed:', err.message);
    }
  },

  // =======================================================================
  // NOTIFICATIONS — POST /notifications/send
  // =======================================================================
  sendNotification: async function (req, res) {
    const body = req.body || {};
    const {
      notificationId,
      channel = 'slack',
      eventType,
      organizationId,
      userId,
      payload = {}
    } = body;

    const EVENTS = new Set([
      'create_responsibility',
      'update_responsibility',
      'complete_responsibility'
    ]);

    if (channel !== 'slack') {
      return res.status(400).json({ success: false, error: 'Only channel "slack" is supported.' });
    }
    if (!EVENTS.has(eventType)) {
      return res.status(400).json({
        success: false,
        error: 'eventType must be create_responsibility | update_responsibility | complete_responsibility'
      });
    }
    if (!organizationId) {
      return res.status(400).json({ success: false, error: 'organizationId is required.' });
    }
    if (!userId && !payload.email) {
      return res.status(400).json({ success: false, error: 'userId or payload.email is required.' });
    }

    try {
      const org = await OrganizationRepository.findById(organizationId);
      if (!org) {
        return res.status(404).json({ success: false, error: 'Organization not found.' });
      }
      if (!org.bot_access_token || !org.slack_enabled) {
        return res.status(400).json({
          success: false,
          error: 'Slack is not active for this organization.'
        });
      }

      let user = userId ? await UserRepository.findById(userId) : null;
      if (!user && payload.email) {
        user = await UserRepository.findByEmail(payload.email);
      }
      if (!user) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      if (user.org_id !== organizationId) {
        return res.status(400).json({
          success: false,
          error: 'userId does not belong to organizationId.'
        });
      }
      if (!user.slack_user_id) {
        return res.status(400).json({
          success: false,
          error: 'This user has not linked their Slack account yet.'
        });
      }

      const message = SlackService.buildResponsibilityNotification(eventType, payload);
      await SlackService.sendBlockMessage(org.bot_access_token, user.slack_user_id, message);

      return res.json({
        success: true,
        notificationId: notificationId || null,
        eventType,
        channel: 'slack',
        organizationId,
        userId: user.id
      });
    } catch (err) {
      console.error('[sendNotification] failed:', err.message);
      return res.status(502).json({
        success: false,
        error: 'Failed to send the Slack notification. Please try again.'
      });
    }
  }
};
