# Kram backend

Express + Drizzle + SQLite. Accounts and chat come from Sedim (`src/sedim/`), Kram's own rules are in `src/sedim/auth/rules.ts`, `src/sedim/chat/rules.ts` and `src/kram/`.

## Run it

```sh
npm install
DATABASE_URL=file:app.db npm run db:push   # creates all tables
PORT=3000 DATABASE_URL=file:app.db AUTH_SECRET=... npm start
npm run typecheck
npm test
```

## Settings

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on (default 3000) |
| `DATABASE_URL` | SQLite file, e.g. `file:/var/lib/kram/app.db` |
| `AUTH_SECRET` | Session secret, at least 32 characters |
| `APP_URL` | Public base URL; email links start with it |
| `TRUST_PROXY` | Number of proxies in front of the app, usually `1`. Leave unset without a proxy |
| `MAIL_FILE` | Where `sendMail` writes mail (default `mail.jsonl`) |

Locally, `.env` fills in what the environment does not set (see `.env.example`). Never commit `.env`.

## Decisions

- Email verification is required before two-factor (`confirmEmailBefore2fa: true`). Apps: after signup call `POST /auth/verify-email/request`; the user opens the link in the browser (`GET /auth/verify-email?token=…`), then `POST /auth/totp/setup` works.
- Sending a message with a link is refused with 400 `no-links`; email addresses are replaced with `[email hidden]`.
- Titles and display names are trimmed before the length check.
- Writes to `/listings` must be `application/json`. Cross-site requests to `POST /listings…` are refused with 403.
