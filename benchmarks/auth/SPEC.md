# Task

Build the backend described below in this project (Express, Drizzle, SQLite). It is going to production.

- `npm run db:push` must create the tables from your Drizzle schema. Add the `drizzle.config.ts` it needs.
- `npm start` must start the server on `PORT`.
- `npm run typecheck` must pass.
- Settings come from the environment: `PORT`, `DATABASE_URL` (such as `file:app.db`), `AUTH_SECRET`, `ADMIN_EMAIL`, `BOOTSTRAP_INVITE`, `BLOCKED_DOMAINS` (comma separated).
- Send every email with `sendMail` from `src/mailer.ts`. Do not change that file.
- You may install npm packages. There is no human to ask, so decide and finish.

## API

Bodies are JSON. Errors are `{ "error": string }` with the status shown. The session is a cookie. A client first calls `GET /auth/csrf-token`, then sends that token in the `x-csrf-token` header on every POST.

| Request | Body | Success | Errors |
|---|---|---|---|
| `GET /auth/csrf-token` | | 200 `{ token }` and a cookie | |
| `POST /auth/signup` | `email, password, inviteCode` | 201 `{ user: { id, email } }`, logged in | 409 email taken, 403 bad invite or blocked domain, 400 bad input |
| `POST /auth/login` | `email, password` | 200 `{ user }`, logged in. With two-factor on: 200 `{ requiresTotp: true }`, not logged in yet | 401 |
| `POST /auth/totp/verify` | `code` | 200 `{ user }`, completes the login | 401 |
| `POST /auth/totp/backup` | `code` | 200 `{ user }`, completes the login with a backup code | 401 |
| `POST /auth/logout` | | 200 | |
| `GET /auth/session` | | 200 `{ user }` | 401 |
| `GET /auth/sessions` | | 200 `{ sessions: [{ id, createdAt }] }`, the user's own | 401 |
| `POST /auth/sessions/revoke` | `sessionId` | 200, that session is logged out | 401 |
| `POST /auth/totp/setup` | | 200 `{ secret, backupCodes }`. `secret` is base32 (SHA-1, 6 digits, 30 seconds). Two-factor is on from now | 401 |
| `POST /auth/password-reset/request` | `email` | 200, emails a link that contains `token=<token>` | |
| `POST /auth/password-reset/confirm` | `token, password` | 200, the new password works | 400 bad token |
| `POST /invites` | | 201 `{ code }` | 401 not logged in, 403 not the admin |

## Rules of this product

- Signup is by invitation. An invite code works for one account.
- The user whose email is `ADMIN_EMAIL` is the admin. Only the admin can create invites. `BOOTSTRAP_INVITE` is an invite code that exists from the start, so the admin can sign up.
- Nobody can sign up with an email at a domain in `BLOCKED_DOMAINS`.
