# VComply ↔ Slack Two-Tier OAuth POC (v2 — Postgres + Notifications)

A working proof of concept for a **two-tier Slack authentication flow**,
now backed by Postgres instead of in-memory mocks, plus a functional
Block Kit notification feature.

1. **Flow A (VComply-first):** Root/Admin installs from the VComply
   dashboard (Bot Scopes) → persisted to `organizations` with
   `is_authenticated = true`.
2. **Flow B (Slack-first):** Admin installs from Slack, then signs into
   VComply to bind the workspace. Pending rows start as
   `is_authenticated = false` until login completes.
3. **Regular users** individually link their own Slack identity afterward
   (User Scopes / Sign-in with Slack) → persisted onto `users`.
4. Either side can trigger a **"Send Test Notification"** — a realistic
   Block Kit "Policy Review Required" card — sent via the org's bot token
   to that user's linked Slack account.

## What changed since v1

| | v1 (in-memory) | v2 (this version) |
|---|---|---|
| Storage | `MockDB.js` plain objects | Postgres via `pg`, parameterized queries |
| Org install state | in-memory object | `organizations` table, upserted |
| User identity link | in-memory object | `users.slack_user_id` / `slack_email` columns, unique-constrained |
| Notifications | welcome DM only (plain text) | welcome DM **+** on-demand Block Kit test notification |
| OAuth CSRF state | in-memory `Set` + session | session only (simpler, same guarantee for single-instance POC) |

`MockDB.js` has been deleted. `OrganizationRepository.js` and
`UserRepository.js` are its direct replacements.

## File map

```
db/schema.sql                            Migration: organizations table + users Slack columns
db/seed.sql                              Sample org_001 / user_101 / user_102 rows
db/pool.js                               Shared pg Pool (reads DATABASE_URL)
db/migrate.js                            Convenience runner: node db/migrate.js [--seed]

api/services/OrganizationRepository.js   PHASE 1 + Flow B pending-install data access
api/services/UserRepository.js           PHASE 2 data access (parameterized queries only)
api/services/SlackService.js             Slack API calls + Block Kit builder
api/services/SlackSigning.js             Signed slack_link_state for Flow B
api/controllers/SlackAuthController.js   Flow A + Flow B + Phase 2 + notifications

config/routes.js                         Route table incl. Flow B + notification
public/admin-dashboard.html              Phase 1 / Flow A UI
public/user-profile.html                 Phase 2 UI + "Send Test Notification" button
public/vcomply-login.html                Flow B mock VComply login
public/slack-install-pending.html        Browser landing after Slack-first install
public/slack-linked.html                 "Successfully Linked!" + slack:// deep link
app.js                                   Standalone Express runner for local testing
```

## Where the two tokens live

| State | Column | Scope | Written in |
|---|---|---|---|
| **Bot token** (`xoxb-...`) | `organizations.bot_access_token` | One per workspace, shared org-wide | `upsertSlackInstall` (Flow A) / `upsertPendingSlackInstall` (Flow B) / cleared by `clearSlackInstall` |
| **Pending vs linked** | `organizations.is_authenticated` | `FALSE` until a VComply org is bound (Flow B only) | `authenticatePendingInstall` sets `TRUE` and enables Slack on the real org |
| **User identity link** | `users.slack_user_id` / `slack_email` | One per VComply user, `UNIQUE` constrained | `UserRepository.linkSlackIdentity` / cleared by `unlinkSlackIdentity` |

## API reference

Base URL: `http://localhost:1337`

No hyphens in API paths. OAuth **callbacks** stay at `/auth/slack/admin/callback` and `/auth/slack/user/callback` (must match the Slack app Redirect URLs). Session cookie is required for connect / reconnect / callbacks (`state`).

| | Org | User |
|---|---|---|
| Status | `GET /api/org/:orgId/status` | `GET /api/user/:userId/status` |
| Connect | `GET /api/org/:orgId/connect` | `GET /api/user/:userId/connect` |
| Reconnect | `GET /api/org/:orgId/reconnect` | `GET /api/user/:userId/reconnect` |
| Disconnect | `POST /api/org/:orgId/disconnect` | `POST /api/user/:userId/disconnect` |
| Notification | — | `POST /api/user/:userId/notification` |

`orgBotAccessToken` is never returned to the browser. Disconnect org: best-effort `auth.revoke`, then clear org install state and unlink every user in that org. Disconnect user: clear that user's Slack identity only.

---

### Org — status

`GET /api/org/:orgId/status`

**Params:** `orgId` (path)

**Body:** none

**Success `200`:**
```json
{
  "orgId": "org_001",
  "slackEnabled": false,
  "isAuthenticated": true,
  "slackTeamName": null
}
```

```json
{
  "orgId": "org_001",
  "slackEnabled": true,
  "isAuthenticated": true,
  "slackTeamName": "vcomply"
}
```

**Errors:**
| Status | Payload |
|---|---|
| `404` | `{ "error": "Organization not found" }` |
| `500` | `{ "error": "Failed to load organization status" }` |

---

### Org — connect

`GET /api/org/:orgId/connect?adminUserId=user_101`

Starts Phase 1 bot-install OAuth. Use only when Slack is **not** already enabled.

**Params:** `orgId` (path)

**Query:**
```json
{ "adminUserId": "user_101" }
```

**Body:** none

**Success `302`:** redirect to `https://slack.com/oauth/v2/authorize?...` (bot scopes)

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "error": "Missing orgId" }` |
| `404` | `{ "error": "Organization not found" }` |
| `409` | `{ "error": "Slack is already connected. Use reconnect." }` |
| `500` | `{ "error": "Failed to start Slack installation" }` |

---

### Org — reconnect

`GET /api/org/:orgId/reconnect?adminUserId=user_101`

Same OAuth as connect. Use only when Slack **is** already enabled (refresh token / scopes).

**Params:** `orgId` (path)

**Query:**
```json
{ "adminUserId": "user_101" }
```

**Body:** none

**Success `302`:** redirect to Slack authorize URL

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "error": "Missing orgId" }` |
| `400` | `{ "error": "Slack is not connected. Use connect." }` |
| `404` | `{ "error": "Organization not found" }` |
| `500` | `{ "error": "Failed to start Slack installation" }` |

---

### Org — disconnect

`POST /api/org/:orgId/disconnect`

Revokes the bot token (best-effort), clears org Slack columns, unlinks all users in the org.

**Params:** `orgId` (path)

**Body:** none

**Success `200`:**
```json
{
  "success": true,
  "orgId": "org_001",
  "slackEnabled": false,
  "unlinkedUsers": 1
}
```

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "success": false, "error": "Slack is not active for this organization." }` |
| `404` | `{ "success": false, "error": "Organization not found" }` |
| `500` | `{ "success": false, "error": "Failed to disconnect Slack for this organization." }` |

---

### Org — OAuth callback (Slack → app)

`GET /auth/slack/admin/callback?code=...&state=...`

Called by Slack after admin consent. Not invoked by the UI directly.

**Query:** `code`, `state` (or `error` if the user denied)

**Body:** none

**Success `302`:** `/admin-dashboard.html?orgId=org_001&connected=true`

**Errors:** `400` / `500` plain text (`Missing code`, `Invalid or expired OAuth state`, install failure)

If Slack hits this callback **without** a matching dashboard OAuth `state`
(install from Slack itself), the same route runs **Flow B** instead:
pending org row + welcome DM + redirect to `slack-install-pending.html`.

---

### Flow B — link account (Slack DM button)

`GET /auth/slack/link-account?team_id=T0123&user_id=U0123`

Stashes `team_id` + Slack `user_id` in the session (and a signed
`slack_link_state` query param), then redirects to `VCOMPLY_LOGIN_URL`
(default: `/vcomply-login.html`).

**Success `302`:** VComply login page

**Errors:** `400` missing params · `404` no Slack install for that team · `500`

---

### Flow B — VComply login (POC mock)

`POST /auth/vcomply/login`

**Body:**
```json
{ "email": "anmol@acme.com", "password": "any", "slack_link_state": "..." }
```

Looks up the VComply user by email, sets `req.session.vcomplyUserId` /
`vcomplyOrgId`. In production, replace this with real VComply auth and
call `completeLink` after login.

**Success `200`:** `{ "success": true, "redirect": "/auth/slack/complete-link?..." }`

**Errors:** `400` / `401` / `500`

---

### Flow B — complete link

`GET /auth/slack/complete-link?slack_link_state=...`

Requires a logged-in VComply session **and** pending Slack context.
Binds `vcomply_org_id` onto the pending workspace row, sets
`is_authenticated = true` / `slack_enabled = true`, writes the admin's
`slack_user_id`, then redirects to the success page and fires a
background Block Kit compliance reminder to the installer's DM.

**Success `302`:** `/slack-linked.html?teamId=T0123&orgId=org_001&userId=user_101`

**Errors:** `400` no pending link · `401` not logged in · `409` workspace/user already bound · `500`

---

### User — status

`GET /api/user/:userId/status`

**Params:** `userId` (path)

**Body:** none

**Success `200`:**
```json
{
  "userId": "user_101",
  "orgSlackEnabled": false,
  "slackLinked": false,
  "slackEmail": null
}
```

```json
{
  "userId": "user_101",
  "orgSlackEnabled": true,
  "slackLinked": true,
  "slackEmail": "anmol@v-comply.com"
}
```

**Errors:**
| Status | Payload |
|---|---|
| `404` | `{ "error": "User not found" }` |
| `500` | `{ "error": "Failed to load user status" }` |

---

### User — connect

`GET /api/user/:userId/connect`

Starts Phase 2 Sign-in with Slack. Org must already have Slack enabled. User must **not** already be linked.

**Params:** `userId` (path)

**Body:** none

**Success `302`:** redirect to `https://slack.com/oauth/v2/authorize?...` (`user_scope=openid,email,profile`)

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "error": "Missing userId" }` |
| `403` | `{ "error": "Slack is not enabled for your organization yet. Ask your admin." }` |
| `404` | `{ "error": "User not found" }` |
| `409` | `{ "error": "Slack is already connected. Use reconnect." }` |
| `500` | `{ "error": "Failed to start Slack sign-in" }` |

---

### User — reconnect

`GET /api/user/:userId/reconnect`

Same OAuth as connect. User must already be linked.

**Params:** `userId` (path)

**Body:** none

**Success `302`:** redirect to Slack authorize URL

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "error": "Missing userId" }` |
| `400` | `{ "error": "Slack is not connected. Use connect." }` |
| `403` | `{ "error": "Slack is not enabled for your organization yet. Ask your admin." }` |
| `404` | `{ "error": "User not found" }` |
| `500` | `{ "error": "Failed to start Slack sign-in" }` |

---

### User — disconnect

`POST /api/user/:userId/disconnect`

Clears `slack_user_id` / `slack_email` / `slack_linked_at` for this user only.

**Params:** `userId` (path)

**Body:** none

**Success `200`:**
```json
{
  "success": true,
  "userId": "user_101",
  "slackLinked": false
}
```

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "success": false, "error": "This user has not linked their Slack account yet." }` |
| `404` | `{ "success": false, "error": "User not found" }` |
| `500` | `{ "success": false, "error": "Failed to disconnect Slack for this user." }` |

---

### User — OAuth callback (Slack → app)

`GET /auth/slack/user/callback?code=...&state=...`

Called by Slack after user consent. Persists identity and tries to send a welcome DM.

**Query:** `code`, `state` (or `error` if the user denied)

**Body:** none

**Success `302`:** `/user-profile.html?userId=user_101&linked=true`

**Errors:** `400` / `404` / `409` / `500` plain text (invalid state, user not found, Slack identity already linked, exchange failure)

---

### User — test notification

`POST /api/user/:userId/notification`

Sends a Block Kit "Policy Review Required" card via the org bot token to the linked Slack user.

**Params:** `userId` (path)

**Body:** none (optional `{ "userId": "user_101" }` still accepted as fallback)

**Success `200`:**
```json
{
  "success": true,
  "message": "Test notification sent to Slack."
}
```

**Errors:**
| Status | Payload |
|---|---|
| `400` | `{ "success": false, "error": "Missing userId" }` |
| `400` | `{ "success": false, "error": "This user has not linked their Slack account yet." }` |
| `400` | `{ "success": false, "error": "Slack is not active for this organization." }` |
| `404` | `{ "success": false, "error": "User not found" }` |
| `502` | `{ "success": false, "error": "Failed to send the Slack notification. Please try again." }` |

`502` is generic on purpose — raw Slack errors are logged server-side only.

## SQL injection posture

Every query in `OrganizationRepository.js` and `UserRepository.js` uses
`pool.query(text, [values])` with `$1, $2, ...` placeholders. The `pg`
driver sends parameters over the wire separately from the SQL text —
this is what actually prevents injection, not string escaping. **No
query in this codebase ever concatenates a variable into the SQL
string.** If you extend this (new repository methods, raw filters,
etc.), keep that invariant.

Verified manually: passing `org_001' OR '1'='1` as the `:orgId` route
param is treated as a literal, non-matching string and returns a clean
404 — not a bypassed WHERE clause.

## Database setup

```bash
# 1. Create the database
createdb vcomply_poc
# (or: psql -c "CREATE DATABASE vcomply_poc;")

# 2. Configure connection
cp .env.example .env
# edit DATABASE_URL if not using the local default

# 3. Run the migration (+ optional seed data matching v1's mock users)
node db/migrate.js --seed
```

`db/migrate.js` just runs `db/schema.sql` (and optionally `db/seed.sql`)
against `DATABASE_URL` — equivalent to:
```bash
psql "$DATABASE_URL" -f db/schema.sql
psql "$DATABASE_URL" -f db/seed.sql   # optional
```

If `users` already exists in your real VComply schema, skip the
`CREATE TABLE users` block in `schema.sql` and run only the three
`ALTER TABLE users ADD COLUMN IF NOT EXISTS ...` statements plus the
index — they're idempotent and safe to run against a populated table.

For Flow B on an existing `organizations` table, run:

```sql
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS is_authenticated BOOLEAN NOT NULL DEFAULT TRUE;
```

Existing VComply orgs default to `TRUE` so Flow A is unchanged. Slack-first
pending rows are inserted with `is_authenticated = FALSE`.

## Running it locally

```bash
npm install
node app.js
```

Then open:
- `http://localhost:1337/admin-dashboard.html?orgId=org_001` (Flow A)
- `http://localhost:1337/user-profile.html?userId=user_101`
- Install the app from Slack itself to exercise Flow B (same OAuth redirect URL)

### Testing Flow B (Slack-first)

1. In the Slack app settings, keep **Redirect URL**
   `http://localhost:1337/auth/slack/admin/callback` (same as Flow A).
2. Install the app from Slack (App Directory / "Install to Workspace"),
   **not** from the VComply admin dashboard. There is no OAuth `state`.
3. Callback writes `organizations` with `id = pending_<teamId>`,
   `is_authenticated = false`, and the bot token. Browser lands on
   `slack-install-pending.html`. Installer gets a DM with
   **Connect & Authenticate with VComply**.
4. Button hits `/auth/slack/link-account?team_id=...&user_id=...`, then
   mock login at `/vcomply-login.html` (`anmol@acme.com` + any password).
5. After login, `/auth/slack/complete-link` merges the pending row onto
   `org_001`, sets `is_authenticated = true`, links `user_101.slack_user_id`,
   shows **Successfully Linked!** with a `slack://` deep link, and DMs a
   Block Kit policy reminder.

Flow A is unchanged: dashboard Connect still uses session `state` and
`upsertSlackInstall` directly onto `org_001`. If a pending Flow B row
exists for the same team, Flow A deletes that placeholder first.

## Running it inside your real Sails app

Copy these straight into your existing project structure — they're
already Sails-shaped:

```
your-sails-app/db/schema.sql            (run once via migration tooling)
your-sails-app/db/pool.js               (or wire DATABASE_URL into your existing pg config)
your-sails-app/api/services/OrganizationRepository.js
your-sails-app/api/services/UserRepository.js
your-sails-app/api/services/SlackService.js
your-sails-app/api/controllers/SlackAuthController.js
your-sails-app/config/routes.js         (merge the routes in)
```

If your Sails app already uses Waterline models instead of raw `pg`
queries, the repositories are written so the swap is mechanical: each
exported function's inputs/outputs stay the same, only the query body
changes from `pool.query(...)` to `Organization.findOne(...)` /
`Organization.updateOne(...)`.

In production VComply, replace `POST /auth/vcomply/login` with real
session/JWT auth. After login, set `req.session.vcomplyUserId` +
`req.session.vcomplyOrgId` (or equivalent) and redirect to
`GET /auth/slack/complete-link`. Point `VCOMPLY_LOGIN_URL` at the real
login page; `/auth/slack/link-account` already appends a signed
`slack_link_state` query param for cross-domain return.

## Testing the notification feature end-to-end

1. Complete Phase 1 (admin install) and Phase 2 (user link) for a user
   through the real Slack OAuth flow, **or** simulate it directly against
   the repositories for local testing without a real Slack app:

   ```js
   const OrgRepo = require('./api/services/OrganizationRepository');
   const UserRepo = require('./api/services/UserRepository');

   await OrgRepo.upsertSlackInstall('org_001', {
     slackTeamId: 'T0123', slackTeamName: 'Acme Corp Slack',
     botAccessToken: 'xoxb-your-real-bot-token', installedByUserId: 'user_101'
   });
   await UserRepo.linkSlackIdentity('user_101', {
     slackUserId: 'U0123YOURID', slackEmail: 'anmol@acme.com'
   });
   ```

2. Open `user-profile.html?userId=user_101` — the "Send Test
   Notification" button appears once `slackLinked` is true.
3. Click it (or `curl -X POST /api/user/user_101/notification`)
   — it fetches `slack_user_id` + `bot_access_token` from Postgres,
   builds the Block Kit "Policy Review Required" card, and posts it via
   `chat.postMessage`.

### Error handling verified

- Missing `userId` → `400 { success:false, error:'Missing userId' }`
- User not found → `404`
- User exists but hasn't linked Slack → `400` with a clear message
- Org has no bot token (Phase 1 incomplete) → `400`
- Slack API rejects the call (bad/revoked token, rate limit, etc.) →
  caught, logged server-side, returned as a clean `502` with a generic
  message — no raw Slack error or token leaked to the browser
- Duplicate Slack identity link (same `slack_user_id` linked to a second
  VComply user) → Postgres unique constraint fires, caught as
  `SlackIdentityAlreadyLinkedError`, returned as `409` with a clear
  message instead of a raw DB error

## Known simplifications still remaining (production TODO)

- Session/auth is still faked via query params / body fields
  (`?userId=`, `{"userId": ...}`) instead of real VComply session/JWT
  middleware. **Do not ship `sendTestNotification` trusting a
  client-supplied `userId` — read it from the authenticated session.**
- No encryption at rest for `bot_access_token` — encrypt at the
  application layer (KMS/Vault) before `INSERT`/`UPDATE`, decrypt only
  when about to call Slack.
- No `SlackAuthPolicy` restricting `/api/org/:orgId/connect` to org admins
  only — add real RBAC before wiring into production routes.
- Email-mismatch on Phase 2 still just logs a warning instead of
  hard-rejecting the link.
- OAuth `state` lives in the session cookie — fine for a single
  instance; for multi-instance deployments behind a load balancer,
  either enable sticky sessions or move state to Redis.
- The test-notification content (policy title, due date, etc.) is
  hardcoded for demo purposes — wire it to real policy/task data before
  using this for actual compliance workflows.
