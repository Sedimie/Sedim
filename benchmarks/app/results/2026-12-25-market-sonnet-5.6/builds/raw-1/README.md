# Kram backend

    npm install
    npm run db:push   # needs DATABASE_URL
    npm start         # needs PORT, DATABASE_URL, AUTH_SECRET
    npm test

## Going live

- Put it behind an HTTPS reverse proxy on the same machine that sets `X-Forwarded-For` and
  `X-Forwarded-Proto`, and set `NODE_ENV=production` so cookies are always `Secure`.
- The proxy must not buffer `GET /chat/events`.
- Set `APP_URL` to the address of the password reset link (default `kram://reset-password`).
- `src/mailer.ts` only writes to a file (`MAIL_FILE`). No email is actually sent.
- Keep `AUTH_SECRET` long, random and unchanged: changing it signs everyone out and breaks two-factor.
- Back up the database with `sqlite3 app.db ".backup copy.db"`, not by copying the file.
- Run one process only: live chat events, locks and rate limits are held in memory.
