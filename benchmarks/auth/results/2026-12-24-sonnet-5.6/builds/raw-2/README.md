# Invite-only auth backend

    npm install
    npm run db:push   # needs DATABASE_URL
    npm start
    npm test
    npm run typecheck

The API is described in `SPEC.md`.

## Environment

| Name | Notes |
|---|---|
| `PORT` | default 3000 |
| `DATABASE_URL` | required, such as `file:app.db` |
| `AUTH_SECRET` | required; at least 32 random characters (`openssl rand -base64 32`). Changing it logs everyone out and **breaks existing two-factor enrolments and backup codes** |
| `ADMIN_EMAIL` | required |
| `BOOTSTRAP_INVITE` | the first invite. Keep it secret and sign up as the admin straight away: whoever holds it can register any address, including the admin's |
| `BLOCKED_DOMAINS` | comma separated; subdomains are blocked too |
| `APP_URL` | **set in production**: base of the password reset link (`<APP_URL>/reset-password?token=...`) |
| `COOKIE_SECURE` | cookies are HTTPS-only by default; `false` only for plain-HTTP development |
| `TRUST_PROXY` | number of reverse proxies in front, so rate limits see real client IPs |

## Before going live

- `src/mailer.ts` is a development mailer: it appends to a file, reset tokens included. Real delivery is needed.
- Serve over HTTPS.
- The frontend needs a page at `/reset-password` that posts to `/auth/password-reset/confirm`.
- Rate limits are held in memory: run one instance, or move them to shared storage.
- `db:push` uses `--force`, which can drop data when the schema changes. Back up first, or switch to migrations.
