---
title: Auth API
description: Routes, server functions and browser functions in the auth module.
slug: auth/api
---

All of this is code in your project, under `src/sedim/auth`. Change what you like.

## Routes

They are mounted at `/api/auth` on Next.js and at `/auth` on Express, Hono and Fastify. Keep `basePath` in `config.ts` the same as the place where you mount them, because emailed links and OAuth callbacks are built from it.

Every `POST` needs the token from `GET /csrf-token` in an `x-csrf-token` header. The browser functions below do this for you.

| Route | Body | Result |
| --- | --- | --- |
| `GET /csrf-token` | | `{ token }` |
| `POST /signup` | `email, password` | `{ user }` and a session |
| `POST /login` | `email, password` | `{ user }` and a session, or `{ requiresTotp: true }` |
| `POST /logout` | | Ends the session |
| `GET /session` | | `{ user }`, or 401 |
| `GET /sessions` | | `{ sessions }` |
| `POST /sessions/revoke` | `sessionId` | Ends one of your sessions |
| `POST /sessions/revoke-all` | | Ends all your sessions |
| `POST /magic-link` | `email` | Always `{ ok: true }`, unless limited |
| `GET /magic-link/verify?token=` | | Signs in, or goes to `/login/verify` for a 2FA code |
| `GET /oauth/:provider` | | Goes to the provider |
| `GET /oauth/:provider/callback` | | Signs in, or goes to `/login/verify` |
| `POST /password-reset/request` | `email` | Always `{ ok: true }` |
| `POST /password-reset/confirm` | `token, password` | Sets the password and ends all sessions |
| `POST /verify-email/request` | | Emails a link to confirm your address |
| `GET /verify-email?token=` | | Confirms it, in the same browser session, then goes to `/two-factor` |
| `POST /totp/setup` | | `{ setupToken, secret, uri }`. Saves nothing yet |
| `POST /totp/enable` | `setupToken, code` | `{ backupCodes }`, shown once |
| `POST /totp/disable` | `code` | Takes an authenticator or backup code |
| `POST /totp/verify` | `code` | Second step of signing in |
| `POST /totp/backup` | `code` | The same with a backup code |
| `POST /password/change` | `password, newPassword` | Ends your other sessions |
| `POST /email/change` | `email, password` | Emails a link to the new address. It changes when you open it |
| `POST /account/delete` | `password` | Deletes the account |
| `POST /refresh` | | `{ accessToken, expiresAt }`, a JWT for your other services, for 15 minutes |
| `GET /passkeys`, `POST /passkeys/options`, `/passkeys/add`, `/passkeys/remove` | | Your passkeys. Changes need the password |
| `POST /passkeys/login/options`, `POST /passkeys/login` | `response` | Signs in without a password or 2FA code |
| `GET /teams`, `GET /teams/members?teamId=` | | Your teams, and one with its members and invitations |
| `POST /teams/create`, `/teams/rename`, `/teams/delete` | `name`, `teamId` | Only the owner deletes |
| `POST /teams/invite`, `/teams/invite/cancel`, `/teams/join` | `teamId, email, role` | Invitations by email, for 7 days, for that address only |
| `POST /teams/role`, `/teams/remove` | `teamId, userId` | Change roles, remove someone or leave |

Errors are `{ error }` with a short code, such as `invalid-credentials`, `rate-limited` (429) or `totp-invalid`. The full list is `AuthError` in `adapters/framework/operations.ts`.

On Express, Hono and Fastify, create the pages `/login/verify`, `/two-factor` and `/reset-password` yourself. On Next.js they are part of the install for the features you choose.

## Protect a route

**Next.js**

```ts
import { authConfig, getSession } from '@/sedim/auth'

const session = await getSession(authConfig) // { user, session } or null
```

**Express**

```ts
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'

app.use(sessionMiddleware)
app.use('/auth', authRouter)
app.get('/me', requireAuth, (_req, res) => res.json({ id: res.locals['authUser'].id }))
```

**Hono**

```ts
import { authConfig, authRoutes } from './sedim/auth'
import { createHonoSessionMiddleware, requireAuth } from './sedim/auth/adapters/framework/hono'

app.use('*', createHonoSessionMiddleware(authConfig))
app.route('/auth', authRoutes)
app.get('/me', requireAuth, c => c.json({ id: c.var.user!.id }))
```

**Fastify**

```ts
import { authPlugin, requireAuth, sessionHook } from './sedim/auth'

app.addHook('onRequest', sessionHook)
app.register(authPlugin, { prefix: '/auth' })
app.get('/me', { preHandler: requireAuth }, async req => ({ id: req.authUser!.id }))
```

Login limits use the client address. Behind a proxy, set `trust proxy` on Express or `trustProxy` on Fastify, or everyone shares the address of the proxy.

## Server functions

They are in `adapters/framework/operations.ts`, work with any framework, and take the database adapter first. Most return `{ ok: true, data }` or `{ ok: false, error }`.

| Function | After `db` |
| --- | --- |
| `signupWithPassword` | `ip, email, password` |
| `loginWithPassword` | `ip, email, password` |
| `validateRequest` | `token`. Returns `{ user, session }` or `null` |
| `logout` | `tokenHash` |
| `createMagicLink`, `verifyMagicLink` | `email, ip` and `token` |
| `createEmailVerification`, `verifyEmail` | `user` and `userId, token` |
| `createPasswordResetToken`, `confirmPasswordReset` | `email` and `token, newPassword` |
| `startTotpSetup` | `user, authSecret, issuer` |
| `enableTotp`, `disableTotp` | `authSecret, userId, setupToken, code` and `authSecret, userId, code` |
| `completeTotpLogin`, `verifyBackupCode` | `authSecret, userId, code, ip` and `userId, code` |
| `listUserSessions`, `revokeAllSessions` | `userId` |
| `revokeSession` | `userId, sessionId` |

Password, magic link and OAuth sign-ins return `needsTotp`. When it is `true` there is no session yet, so ask for a code first.

`requirePermission` and `requireAbac` check roles and policies. They are in the same file.

## Browser functions

`auth-client.ts` has one function per route. Import from that file, not from the index, which also loads server code.

```ts
import { login } from '@/sedim/auth/ui/auth-client'

const result = await login('ada@example.com', password)
if (!result.ok) showError(result.error)
else if ('requiresTotp' in result.data) location.href = '/login/verify'
else welcome(result.data.user)
```

If your API is on another origin, it must allow your site with CORS and credentials.

## Databases

| Database | How | Not possible yet |
| --- | --- | --- |
| Postgres, Neon, SQLite | Drizzle or Prisma | |
| MySQL | Drizzle with `mysql2`, or Prisma | The driver `@planetscale/database` ([#114](https://github.com/Sedimie/Sedim/issues/114)) |
| Turso | Drizzle | Prisma ([#115](https://github.com/Sedimie/Sedim/issues/115)) |
| Cloudflare D1 | Drizzle, with Hono on Workers | Prisma, other frameworks ([#115](https://github.com/Sedimie/Sedim/issues/115)), chat ([#112](https://github.com/Sedimie/Sedim/issues/112)) |
| MongoDB | The `mongodb` driver, also next to Mongoose | Prisma ([#115](https://github.com/Sedimie/Sedim/issues/115)) |

- **Turso** takes its token in the address: `DATABASE_URL=libsql://<name>.turso.io?authToken=<token>`.
- **Cloudflare Workers** cannot run Argon2, so passwords use scrypt there. One hash needs more than the 10 ms of CPU time of the free plan, so password logins need the paid one. Set `compatibility_date` to 2025-04-01 or later, with `nodejs_compat`.
- **MySQL:** `josé@example.com` cannot sign up if `jose@example.com` has an account, and gets a server error ([#113](https://github.com/Sedimie/Sedim/issues/113)).
- **Serverless:** each copy of a function counts login attempts for itself. Keep them in Redis with `rateLimiter.store` in `config.ts`. On D1 they are in the database already.
- Neon, Turso and Workers were tested with local versions of their servers, not with the real services ([#116](https://github.com/Sedimie/Sedim/issues/116)).

## Another database

Implement `DatabaseAdapter` from `adapters/types.ts` and pass it as `db` in `config.ts`. Adapters for Drizzle, Prisma and MongoDB are included.
