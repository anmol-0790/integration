/**
 * SlackSigning.js
 * Verify inbound Slack requests and sign the VComply login state.
 */

const crypto = require('crypto');

function signingSecret() {
  return process.env.SLACK_SIGNING_SECRET || '';
}

function verifySlackRequest(req) {
  const timestamp = req.headers['x-slack-request-timestamp'];
  const signature = req.headers['x-slack-signature'];
  const secret = signingSecret();
  if (!timestamp || !signature || !secret || !req.rawBody) return false;

  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 60 * 5) return false;

  const base = `v0:${timestamp}:${req.rawBody.toString('utf8')}`;
  const digest = crypto.createHmac('sha256', secret).update(base).digest('hex');
  const expected = `v0=${digest}`;

  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (_err) {
    return false;
  }
}

function createLinkState({ slackUserId, slackTeamId }) {
  const payload = Buffer.from(JSON.stringify({
    slackUserId,
    slackTeamId,
    exp: Date.now() + 10 * 60 * 1000
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', signingSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function parseLinkState(state) {
  if (!state || typeof state !== 'string' || !state.includes('.')) return null;
  const [payload, sig] = state.split('.');
  const expected = crypto.createHmac('sha256', signingSecret()).update(payload).digest('base64url');
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  } catch (_err) {
    return null;
  }

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (_err) {
    return null;
  }

  if (!data.slackUserId || !data.slackTeamId || !data.exp || Date.now() > data.exp) return null;
  return data;
}

module.exports = {
  verifySlackRequest,
  createLinkState,
  parseLinkState
};
