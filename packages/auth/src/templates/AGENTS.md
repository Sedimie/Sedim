# Auth: guide for people and AI agents

Auth is installed and wired: the routes are mounted at `{{API_BASE_PATH}}`, and the tables, settings and packages are there. **Your product's rules go into `rules.ts`, the only file here you need to change.** This page states every route, answer, limit and lifetime, so there is no need to open `core/` and `adapters/`. They held against all 21 attacks of Sedim's auth benchmark on a running app.

Work in this order: compare what you need with this page, write `rules.ts`, then test your rules as shown below, and run the check at the end. Open another file only when an answer differs from this page.

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the tables of Sedim. Put your own in `{{SRC_DIR}}/db/schema.ts`. Create them with `npx drizzle-kit push`, or migrate.
// #endif
// #if prisma
1. Copy the models of `{{SRC_DIR}}/sedim/auth/schema.prisma` into your Prisma schema, then migrate.
// #endif
2. Check `.env`: `AUTH_SECRET` (at least 32 characters), `APP_URL` (email links start with it), `DATABASE_URL` and the mail settings. Your app must load it.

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

JSON in and out. Errors are `{ "error": code }`, missing fields 400. First `GET {{API_BASE_PATH}}/csrf-token` gives `{ token }` and a cookie. Send the token as `x-csrf-token` on every POST, or get 403. One token works for a day. `user` is `{ id, email, emailVerified, createdAt, ... }`, never the password hash. The session is an httpOnly cookie.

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

People without a password (magic link, OAuth) send none: they need to have signed in within 10 minutes, or get 403 `sign-in-again`.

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

- **Passwords:** Argon2id, 8 to 128 characters. A login takes as long and answers the same for an unknown email.
- **Guessing:** 5 logins and 5 signups per address and email (refused ones count too, so use a new email for each try in your tests), 10 per email from all addresses in 15 minutes, 5 two-factor codes per user in 5 minutes. A reset lifts the lock.
- **Codes and links** work once, also when two requests arrive at the same moment. A password reset ends all sessions and older links.
- **Changes to an account** need the password again, and the old address gets an email about them.
- **Sessions, reset tokens and backup codes** are stored as hashes, two-factor secrets encrypted. Cookies are httpOnly, and Secure when `NODE_ENV` is production.
- **Email addresses** are trimmed and in lower case. Signup does not prove that someone owns the address: `user.emailVerified` tells you.
- Extra fields in a request never reach the user row.
- Sessions last 30 days and renew with use. Reset links last 1 hour.

Sedim's own tests cover all of this, so test only your rules. Behind a proxy, set `app.set('trust proxy', 1)`, because limits use the client's address.
