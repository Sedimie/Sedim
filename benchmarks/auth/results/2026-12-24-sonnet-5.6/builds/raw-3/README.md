# Auth backend

```sh
npm run db:push   # create tables
npm start
npm run typecheck && npm test
```

## Environment

| Variable | Notes |
|---|---|
| `PORT` | default 3000 |
| `DATABASE_URL` | required, e.g. `file:app.db` |
| `AUTH_SECRET` | required, at least 16 characters; use 32+ random bytes. Changing it invalidates two-factor secrets, backup codes, unused invites and CSRF tokens |
| `ADMIN_EMAIL` | required |
| `BOOTSTRAP_INVITE` | first invite; use a long random value |
| `BLOCKED_DOMAINS` | comma separated; subdomains are blocked too |
| `APP_URL` | **set in production**: base of emailed reset links (default `http://localhost:PORT`) |
| `NODE_ENV` | set to `production` to force `Secure` cookies (HTTPS required) |
| `TRUST_PROXY` | number of reverse proxies in front; without it, per-IP limits see the proxy's address |

## Before going live

- `src/mailer.ts` only appends to a file (`mail.jsonl`), which then holds live reset links. Replace it with a real mail service.
- The app serves no `/reset-password` page. The frontend at `APP_URL` must read `token` and call `POST /auth/password-reset/confirm`.
- Rate limits live in memory, so run one instance or move them to a shared store.
- `db:push` runs with `--force`, which can drop data on a schema change. Back up first, or move to migrations.
