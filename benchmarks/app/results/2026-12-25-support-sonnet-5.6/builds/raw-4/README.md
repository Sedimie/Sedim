# Chat backend

```sh
npm run db:push    # create or update the tables
npm start
npm run typecheck
npm test           # end-to-end, uses a temporary database
```

| Variable | Meaning |
|---|---|
| `PORT` | Port to listen on |
| `DATABASE_URL` | For example `file:app.db` |
| `AUTH_SECRET` | At least 32 random characters. Changing it logs everyone out and breaks two-factor and backup codes |
| `TEAM_DOMAIN` | Email domain of the team |
| `NODE_ENV` | Set to `production` so cookies are `Secure` (needs HTTPS) |
| `TRUST_PROXY` | Number of reverse proxies in front, so limits see the client's address |
| `APP_URL` | Base of the password reset link. Default `https://<TEAM_DOMAIN>`; the link is `<APP_URL>/reset-password?token=…` |

Run exactly one server process: write ordering, rate limits and live events are kept in memory.

`src/mailer.ts` only appends to a file. Replace how it delivers before real users sign up.

## Known gap: team membership is not verified

Anyone can sign up with an address at `TEAM_DOMAIN` that they do not own and is then
treated as team. Require proof of the mailbox before going public.
