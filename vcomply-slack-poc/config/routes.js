/**
 * routes.js
 * =========================================================================
 * Route map for the Slack two-tier OAuth POC.
 * =========================================================================
 */

module.exports.routes = {

  // --- Static UI mockups (served from /public) ---------------------------
  'GET /': { view: 'redirect-to-admin' }, // optional landing, or just hit the html directly

  // --- PHASE 1 / FLOW A: Root/Admin workspace installation ---------------
  'GET /api/org/:orgId/status': 'SlackAuthController.getOrgStatus',
  'GET /api/org/:orgId/connect': 'SlackAuthController.connectOrg',
  'GET /api/org/:orgId/reconnect': 'SlackAuthController.reconnectOrg',
  'POST /api/org/:orgId/disconnect': 'SlackAuthController.disconnectOrg',
  'GET /auth/slack/admin/callback': 'SlackAuthController.adminCallback',

  // --- FLOW B: Slack-first install → VComply login → bind -----------------
  'POST /slack/events': 'SlackAuthController.slackEvents',
  'GET /auth/slack/send-connect': 'SlackAuthController.sendConnectPrompt',
  'GET /auth/slack/link-account': 'SlackAuthController.linkAccount',
  'POST /auth/vcomply/login': 'SlackAuthController.vcomplyLogin',
  'GET /auth/slack/complete-link': 'SlackAuthController.completeLink',

  // --- PHASE 2: Regular user identity mapping ------------------------------
  'GET /api/user/:userId/status': 'SlackAuthController.getUserStatus',
  'GET /api/user/:userId/connect': 'SlackAuthController.connectUser',
  'GET /api/user/:userId/reconnect': 'SlackAuthController.reconnectUser',
  'POST /api/user/:userId/disconnect': 'SlackAuthController.disconnectUser',
  'GET /auth/slack/user/callback': 'SlackAuthController.userCallback',

  // --- Notifications ---------------------------------------------------------
  'POST /notifications/send': 'SlackAuthController.sendNotification'
};
