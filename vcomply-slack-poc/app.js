/**
 * app.js
 * =========================================================================
 * Minimal bootstrap so this POC can be run directly with `node app.js`
 * during local testing, without needing the full `sails` CLI installed.
 *
 * It wires up the exact same controller + routes used by config/routes.js,
 * on top of a plain Express server, and serves the two static HTML mockups
 * from /public. In your actual Sails app, you would drop api/controllers,
 * api/services, and config/routes.js straight into the existing project
 * instead of using this file.
 * =========================================================================
 */

require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');

const SlackAuthController = require('./api/controllers/SlackAuthController');

const app = express();

app.use(express.json());

app.use(session({
  secret: 'poc-secret-change-me',
  resave: false,
  saveUninitialized: true
}));

app.use(express.static(path.join(__dirname, 'public')));

// --- PHASE 1: Root/Admin routes ------------------------------------------
app.get('/api/org/:orgId/status', SlackAuthController.getOrgStatus);
app.get('/api/org/:orgId/connect', SlackAuthController.connectOrg);
app.get('/api/org/:orgId/reconnect', SlackAuthController.reconnectOrg);
app.post('/api/org/:orgId/disconnect', SlackAuthController.disconnectOrg);
app.get('/auth/slack/admin/callback', SlackAuthController.adminCallback);

// --- PHASE 2: Regular user routes ----------------------------------------
app.get('/api/user/:userId/status', SlackAuthController.getUserStatus);
app.get('/api/user/:userId/connect', SlackAuthController.connectUser);
app.get('/api/user/:userId/reconnect', SlackAuthController.reconnectUser);
app.post('/api/user/:userId/disconnect', SlackAuthController.disconnectUser);
app.get('/auth/slack/user/callback', SlackAuthController.userCallback);

// --- Notifications ---------------------------------------------------------
app.post('/api/user/:userId/notification', SlackAuthController.sendTestNotification);

const PORT = process.env.PORT || 1337;
app.listen(PORT, () => {
  console.log(`VComply Slack OAuth POC running at http://localhost:${PORT}`);
  console.log(`  Admin dashboard:  http://localhost:${PORT}/admin-dashboard.html?orgId=org_001`);
  console.log(`  User profile:     http://localhost:${PORT}/user-profile.html?userId=user_101`);
});
