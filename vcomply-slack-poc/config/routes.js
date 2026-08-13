/**
 * routes.js
 * =========================================================================
 * Route map for the Slack two-tier OAuth POC.
 * =========================================================================
 */

module.exports.routes = {

  // --- Static UI mockups (served from /public) ---------------------------
  'GET /': { view: 'redirect-to-admin' }, // optional landing, or just hit the html directly

  // --- PHASE 1: Root/Admin workspace installation -------------------------
  'GET /api/org/:orgId/status': 'SlackAuthController.getOrgStatus',
  'GET /api/org/:orgId/connect': 'SlackAuthController.connectOrg',
  'GET /api/org/:orgId/reconnect': 'SlackAuthController.reconnectOrg',
  'POST /api/org/:orgId/disconnect': 'SlackAuthController.disconnectOrg',
  'GET /auth/slack/admin/callback': 'SlackAuthController.adminCallback',

  // --- PHASE 2: Regular user identity mapping ------------------------------
  'GET /api/user/:userId/status': 'SlackAuthController.getUserStatus',
  'GET /api/user/:userId/connect': 'SlackAuthController.connectUser',
  'GET /api/user/:userId/reconnect': 'SlackAuthController.reconnectUser',
  'POST /api/user/:userId/disconnect': 'SlackAuthController.disconnectUser',
  'GET /auth/slack/user/callback': 'SlackAuthController.userCallback',

  // --- Notifications ---------------------------------------------------------
  'POST /api/user/:userId/notification': 'SlackAuthController.sendTestNotification'
};
