# Auth: guide for people and AI agents

Auth is installed and wired: the routes are mounted at `{{API_BASE_PATH}}`, and the tables, settings and packages are there. **Your product's rules go into `rules.ts`, the only file here you need to change.** This page states every route, answer, limit and lifetime, so there is no need to open `core/` and `adapters/`. They held against all 21 attacks of Sedim's auth benchmark on a running app.

Work in this order: compare what you need with this page, write `rules.ts`, then test your rules as shown below, and run the check at the end. Open another file only when an answer differs from this page.

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the tables of Sedim. Put your own in `{{SRC_DIR}}/db/schema.ts`. {{CREATE_TABLES}} If you had a `users` table, auth uses that one, and Sedim added its columns there.
// #endif
// #if mongodb
1. The collections and their indexes are made with the first signup. People are in `users`: if you had that collection, for example from Mongoose, auth uses it and adds its fields. It needs an `email` that is unique and in lower case. The rest is in `auth_*`.
// #endif
// #if prisma
1. `sedim add` put the models into your Prisma schema. Create the tables with `npx prisma migrate dev`.
// #endif
// #if server
2. Check `.env`: `AUTH_SECRET` (at least 32 characters), `APP_URL` (email links start with it), `DATABASE_URL` and the mail settings. Your app must load it.
// #endif
// #if d1
2. Check `.env`, which `wrangler dev` reads: `AUTH_SECRET` (at least 32 characters), `APP_URL` (email links start with it) and the mail settings. For the deployed Worker set each one with `npx wrangler secret put <name>`.
// #endif

## Where to change what

| You want | Do this |
|---|---|
| Invitations, allowed or blocked domains, terms, a profile or team for each new account | `rules.ts` |
| Send emails with your own function | `sendEmail` in `rules.ts` |
| Change the look of the forms and pages | the files in `ui/` and the pages. They are plain components |
| Add a route of your own | In your app, with the session check below |
| Another way to sign in | `sedim add auth --with <feature>`. It keeps what you have |

Leave `core/` and `adapters/` alone. They hold the security checks. If a change really needs them, edit the few lines, never rewrite the file.

## Rules

```ts
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  sendEmail: ({ to, subject, text, html }) => myMailer(to, subject, text), // without it, the SMTP_* settings
  minPasswordLength: 8, // the default. The most is 128
  // for every way to sign up. `email` is in lower case, `input` is the unchecked JSON of POST /signup
  beforeSignup: async ({ email, method, input }) => {
    if (email.endsWith('@blocked.com')) return { status: 403, error: 'domain-blocked' }
    // An invitation for one account: claim it in one statement, so two requests cannot both have it.
    // The email is known to be free here.
    if (typeof input.invite !== 'string') return { status: 403, error: 'invite-invalid' }
    const claimed = await db.update(invites).set({ usedBy: email }).where(and(eq(invites.code, input.invite), isNull(invites.usedBy))).returning()
    if (claimed.length === 0) return { status: 403, error: 'invite-invalid' }
  },
  afterSignup: async (user, { input }) => {
    await db.insert(profiles).values({ userId: user.id })
  },
  // May this person use another address? Needed once you have beforeSignup: without it, nobody can change theirs
  beforeEmailChange: async (user, email) => {
    if (email.endsWith('@blocked.com')) return { status: 403, error: 'domain-blocked' }
  },
  // before POST /account/delete removes the account. Delete your own data of this person here
  beforeDelete: async user => {
    await db.delete(profiles).where(eq(profiles.userId, user.id))
  },
// #if totp
  confirmEmailBefore2fa: false, // the default, see below
// #endif
}
```

Keep your own data in your own tables with a `userId`, not in the auth tables.

## The signed-in user in your own routes

// #if express
```ts
import { requireAuth, sessionMiddleware } from './sedim/auth'

app.get('/me', sessionMiddleware, requireAuth, (_req, res) => {
  const { id, email } = res.locals['authUser'] // 401 when signed out
  res.json({ id, email })
})
```
// #endif
// #if fastify
```ts
import { requireAuth, sessionHook } from './sedim/auth'

app.addHook('onRequest', sessionHook)
app.get('/me', { preHandler: [requireAuth] }, handler) // 401 when signed out
```
// #endif
// #if hono
```ts
import { authConfig } from './sedim/auth'
import { createHonoSessionMiddleware, requireAuth } from './sedim/auth/adapters/framework/hono'

app.use(createHonoSessionMiddleware(authConfig))
app.get('/me', requireAuth, handler) // 401 when signed out
```
// #endif
// #if nextjs
```ts
import { authConfig, getSession } from '@/sedim/auth'

const user = (await getSession(authConfig))?.user // undefined when signed out
```
// #endif

Routes of your own that change data and use the cookie need protection against other websites: accept only `content-type: application/json`, or check the CSRF token. Put that check on your own routes only, Sedim's routes have theirs.

## API

JSON in and out. Errors are `{ "error": code }`, missing fields 400. First `GET {{API_BASE_PATH}}/csrf-token` gives `{ token }` and a cookie. Send the token as `x-csrf-token` on every POST, or get 403. One token works for a day. `user` is `{ id, email, emailVerified, createdAt, ... }`: only the fields of auth, never other columns of your `users` table. Send those from a route of your own. The session is an httpOnly cookie.

| Request | Body | Answer | Errors |
|---|---|---|---|
// #if email-password
| `POST {{API_BASE_PATH}}/signup` | `email, password`, and more for your rules | 201 `{ user }`, signed in | 409 `email-taken`, 400 `email-invalid` or `password-length`, 429, yours |
| `POST {{API_BASE_PATH}}/login` | `email, password` | `{ user }`, or `{ requiresTotp: true }` with two-factor: not signed in yet, 5 minutes for the code | 401 `invalid-credentials`, 429 |
| `POST {{API_BASE_PATH}}/password-reset/request` | `email` | `{ ok }` always. Emails a link to `APP_URL/reset-password?token=` | |
| `POST {{API_BASE_PATH}}/password-reset/confirm` | `token, password` | `{ ok }`, signs out everywhere | 400 `token-invalid`, `token-expired`, `password-length` |
// #endif
// #if magic-link
| `POST {{API_BASE_PATH}}/magic-link` | `email` | `{ ok }`, emails a link | 429 |
| `GET {{API_BASE_PATH}}/magic-link/verify?token=` | | signs in | 400 |
// #endif
// #if oauth-*
| `GET {{API_BASE_PATH}}/oauth/:provider` | | goes to the provider and comes back signed in | 400 |
// #endif
// #if totp
| `POST {{API_BASE_PATH}}/totp/setup` | | `{ secret, uri, setupToken }`. Show `uri` as a QR code. Not on yet, 10 minutes to enable | 400 `totp-already-enabled`, 401 |
| `POST {{API_BASE_PATH}}/totp/enable` | `setupToken, code` | `{ backupCodes }`, 10 of them, shown once. Two-factor is on | 400, 401 |
| `POST {{API_BASE_PATH}}/totp/disable` | `code` | `{ ok }` | 400, 429 |
| `POST {{API_BASE_PATH}}/totp/verify` or `/totp/backup` | `code` | `{ user }`, second step of the login | 401, 400 without `code`, 429 |
// #endif
// #if email-password | totp
| `POST {{API_BASE_PATH}}/verify-email/request` | | `{ ok }`, emails a link that works while signed in and sets `emailVerified` | 401, 429 |
// #endif
// #if email-password
| `POST {{API_BASE_PATH}}/password/change` | `password, newPassword` | `{ ok }`, signs out the other devices | 401, 403 `password-wrong`, 400 `password-length`, 429 |
// #endif
| `POST {{API_BASE_PATH}}/email/change` | `email, password` | `{ ok }`, emails a link to the new address. It changes when they open it, signed in | 401, 403 `password-wrong` or `email-change-off` (see Rules), 409 `email-taken`, 400, 429, yours |
| `POST {{API_BASE_PATH}}/account/delete` | `password` | `{ ok }`, the account is gone | 401, 403 `password-wrong`, 429 |
| `GET {{API_BASE_PATH}}/session` | | `{ user }` | 401 |
| `GET {{API_BASE_PATH}}/sessions` | | `{ sessions: [{ id, createdAt, expiresAt }] }` | 401 |
| `POST {{API_BASE_PATH}}/sessions/revoke` | `sessionId` | `{ ok }` | 401 |
| `POST {{API_BASE_PATH}}/sessions/revoke-all` | | `{ ok }` | 401 |
| `POST {{API_BASE_PATH}}/logout` | | `{ ok }` | |
// #if jwt
| `POST {{API_BASE_PATH}}/refresh` | | `{ accessToken, expiresAt }`, a JWT for your other services, 15 minutes. Ask again while signed in | 401 |
// #endif
// #if passkeys
| `POST {{API_BASE_PATH}}/passkeys/options` | `password` | `{ options }` for `startRegistration` of `@simplewebauthn/browser` | 401, 403 `password-wrong`, 409 `too-many-passkeys` |
| `POST {{API_BASE_PATH}}/passkeys/add` | `response, name` | 201 `{ passkey: { id, name, createdAt } }` | 400 `passkey-invalid`, 409 |
| `GET {{API_BASE_PATH}}/passkeys` | | `{ passkeys }` | 401 |
| `POST {{API_BASE_PATH}}/passkeys/remove` | `id, password` | `{ ok }` | 403, 404 |
| `POST {{API_BASE_PATH}}/passkeys/login/options` | | `{ options }` for `startAuthentication` | |
| `POST {{API_BASE_PATH}}/passkeys/login` | `response` | `{ user }`, signed in. No two-factor code, because the device checked the person | 401 `passkey-invalid` |
// #endif
// #if teams
| `GET {{API_BASE_PATH}}/teams` | | `{ teams: [{ id, name, role }] }` | 401 |
| `GET {{API_BASE_PATH}}/teams/members?teamId=` | | `{ team, members: [{ userId, email, role, joinedAt }], invites }` | 404 `team-not-found`, also for outsiders |
| `POST {{API_BASE_PATH}}/teams/create` | `name` | 201 `{ team }`, you own it | 400 `name-required`, 429 |
| `POST {{API_BASE_PATH}}/teams/invite` | `teamId, email`, and `role`: `member` or `admin` | `{ ok }`, emails a link to `APP_URL/join?token=` for 7 days | 403 `not-allowed`, 409 `already-member`, 429 |
| `POST {{API_BASE_PATH}}/teams/join` | `token` | `{ teamId }` | 403 `invite-for-another-email`, 400 |
| `POST {{API_BASE_PATH}}/teams/invite/cancel` | `inviteId` | `{ ok }` | 403, 404 |
| `POST {{API_BASE_PATH}}/teams/role` | `teamId, userId, role` | `{ ok }`. Only the owner. `owner` hands the team over | 403, 404 |
| `POST {{API_BASE_PATH}}/teams/remove` | `teamId, userId` | `{ ok }`, also for leaving yourself | 403 `not-allowed` or `owner-stays`, 404 |
| `POST {{API_BASE_PATH}}/teams/rename` or `/teams/delete` | `teamId`, `name` | `{ ok }`. Delete is for the owner | 403, 404 |
// #endif

People without a password (magic link, OAuth) send none: they need to have signed in within 10 minutes, or get 403 `sign-in-again`.

// #if rbac | abac
**Roles:** everyone starts with `role` `user` on the users table. Only your code changes it: `db.update(users).set({ role: 'admin' }).where(eq(users.email, 'me@example.com'))`.
// #endif
// #if rbac
What each role may do stands in `ROLE_DEFINITIONS` in `core/rbac.ts`, which is yours to edit. In a route: `if (!requireRole(user, 'admin'))` or `if (!hasPermission(user, 'delete', 'post'))`, then answer 403. Both come from `sedim/auth`.
// #endif
// #if abac
Policies are a list you pass to `requireAbac(user, {}, resource, action, policies)`. It answers `{ allowed, reason }`. `core/abac.ts` shows their form.
// #endif
// #if rbac | abac

// #endif
// #if teams
**Data of a team:** give your own tables a `teamId`, and check the role in every route that takes one: `const role = await teamRole(authConfig.db, user.id, teamId)` from `sedim/auth` is `owner`, `admin`, `member` or null. Answer 404 when it is null. Before a team is deleted, nothing removes your rows: delete them first, or add it to `teams/delete` in `adapters/framework/teams.ts`. Someone who owns a team with other people gets 409 `team-needs-owner` on `account/delete`.

// #endif
// #if jwt
**JWT:** send the token as `Authorization: Bearer`. The service that gets it calls `verifyAccessToken(token, AUTH_SECRET)` from `sedim/auth/core/jwt`, or any JWT library with HS256, and reads the user id from `sub`. Ending a session stops new tokens, and one that is out works for up to 15 minutes.

// #endif
// #if passkeys
**Passkeys** belong to the domain of `APP_URL`. If that changes, people have to add them again.

// #endif
// #if totp
**Two-factor and unconfirmed addresses:** until someone has confirmed their address, the owner of that mailbox can take the account back with a password reset or a sign-in link, and that removes its 2FA. So nobody can lock you out of your own address. With `confirmEmailBefore2fa: true` people confirm first (400 `email-unverified`), and 2FA always holds.

// #endif
// #if email-password
## Check the finished app

When you are done, run `npx tsx --test {{SRC_DIR}}/sedim/*/check.ts` (or `sedim check`). It starts your app and tests every feature of the installed modules through your own server, in about 15 seconds. It fails when something of yours gets in the way, such as a body check that refuses a request, or a rule that blocks a feature. If your signup needs more than an email and a password, tell it once in `{{SRC_DIR}}/sedim/people.ts`.

// #endif
## Test your rules

`{{SRC_DIR}}/sedim/testing.ts` starts the real app, with an empty database if you use SQLite, handles cookies and CSRF, and catches the emails of auth (`app.mails('ann@b.io')`):

```ts
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startApp } from '../{{SRC_DIR}}/sedim/testing'

let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp({ env: { MY_SETTING: 'x' } }) })
after(() => app.stop())

test('signup needs a name', async () => {
  const refused = await app.visitor().post('{{API_BASE_PATH}}/signup', { email: 'a@b.io', password: 'long enough' })
  assert.equal(refused.status, 400)
  const ann = await app.signUp('ann@b.io', { name: 'Ann' }) // signed in. get, post, patch and delete give { status, body }
  assert.equal((await ann.get('/me')).body.name, 'Ann')
})
```

Run it with `npx tsx --test test/*.test.ts`. The password of everyone from `app.signUp` is `correct horse battery`.

## What it already does

// #if server
- **Passwords:** Argon2id, 8 to 128 characters. A login takes as long and answers the same for an unknown email.
// #endif
// #if d1
- **Passwords:** scrypt, because Workers cannot run Argon2. 8 to 128 characters. A login takes as long and answers the same for an unknown email. One hash needs far more than the 10 ms of CPU time of Cloudflare's free plan.
- **Limits** are counted in the table `rate_limits`, so all copies of the Worker share them.
// #endif
- **Guessing:** 5 logins and 5 signups per address and email (refused ones count too, so use a new email for each try in your tests), 10 per email from all addresses in 15 minutes, 5 two-factor codes per user in 5 minutes. A reset lifts the lock.
- **Codes and links** work once, also when two requests arrive at the same moment. A password reset ends all sessions and older links.
- **Changes to an account** need the password again, and the old address gets an email about them.
- **Sessions, reset tokens and backup codes** are stored as hashes, two-factor secrets encrypted. Cookies are httpOnly, and Secure when `NODE_ENV` is production.
- **Email addresses** are trimmed and in lower case. Signup does not prove that someone owns the address: `user.emailVerified` tells you.
- Extra fields in a request never reach the user row.
- Sessions last 30 days and renew with use. Reset links last 1 hour.

Sedim's own tests cover all of this, so test only your rules. Behind a proxy, set `app.set('trust proxy', 1)`, because limits use the client's address.
