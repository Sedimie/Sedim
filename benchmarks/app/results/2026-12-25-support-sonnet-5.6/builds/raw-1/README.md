# Chat backend

    npm run db:push   # create or update the tables
    npm start
    npm run typecheck
    npm test          # end to end, against a temporary database

## Environment

| Variable | |
|---|---|
| `PORT` | default 3000 |
| `DATABASE_URL` | required, such as `file:app.db` |
| `AUTH_SECRET` | required, 32+ random characters. Changing it breaks enabled two-factor and backup codes |
| `TEAM_DOMAIN` | required |
| `NODE_ENV=production` | marks cookies `Secure` (needs HTTPS) |
| `APP_URL` | base of the password reset link, default `https://TEAM_DOMAIN` |
| `TRUST_PROXY` | number of reverse proxies in front, so rate limits see client addresses |
| `MAIL_FILE` | where the development mailer writes, default `mail.jsonl` |

## Before going live

- **Email addresses are not verified.** Anyone can sign up with an unused `@TEAM_DOMAIN` address and count as team.
- `src/mailer.ts` only writes to a file. No email is delivered, and the file holds live reset links.
- The reset link points to `/reset-password?token=…`. This backend has no such page; the frontend must provide it.
- `db:push` runs with `--force`, which can drop data after a schema change. Back up first.
- Rate limits and event streams live in memory: run one process only.
