# Invite-only auth backend

    npm run db:push && npm start

Required: `PORT`, `DATABASE_URL`, `AUTH_SECRET` (16+ characters; use 32 random bytes), `ADMIN_EMAIL`,
`BOOTSTRAP_INVITE` (keep it secret: with no email verification, whoever holds it can claim the admin account).

Optional: `BLOCKED_DOMAINS` (subdomains are blocked too).

## Set these in production

- `APP_URL`: public base URL for password reset links (default `http://localhost:PORT`).
  The link points to `/reset-password?token=…`, a page your frontend must serve.
- `TRUST_PROXY`: number of reverse proxies in front of the app (default 0). Without it,
  all clients behind a proxy share one rate limit.
- Serve over HTTPS. Cookies are `Secure`; `COOKIE_SECURE=false` is for plain-HTTP testing only.

## Limits

- `src/mailer.ts` is a development mailer that writes to a file. No real email is delivered.
- Rate limits are held in memory: single process only, cleared on restart.
- Changing `AUTH_SECRET` breaks existing two-factor enrolments and backup codes.
- `db:push` uses `--force`, which can drop data on schema changes. Use migrations once there is real data.
