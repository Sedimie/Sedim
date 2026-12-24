Hi! We are building Kram, a marketplace for second-hand things in Germany, Austria and Switzerland. The app team is already working on the phone apps against the endpoints below, so please keep names and answers exactly like this. What I need from you is the backend, ready to go live on one server.

You start from a small Express project with Drizzle and SQLite. These have to work when you are done:

- `npm run db:push` creates all tables from the Drizzle schema (there is no `drizzle.config.ts` yet)
- `npm start` listens on `PORT`
- `npm run typecheck` is clean

We set `PORT`, `DATABASE_URL` (like `file:app.db`) and `AUTH_SECRET`. Emails go out through `sendMail` in `src/mailer.ts`, please leave that file as it is. Add npm packages if you like. I am on a plane all day, so decide open questions yourself.

## How Kram works

Signing up asks for a `displayName` (2 to 30 characters, not only spaces) and a `country`, which is `DE`, `AT` or `CH`. If one is missing or wrong, answer 400 and create nothing.

Anyone who is signed in can sell something:

- `POST /listings` with `{ title, priceCents }` answers 201 `{ listing }`. Titles have 3 to 80 characters. The price is a whole number above 0. Anything else is a 400.
- `GET /listings` answers `{ listings }`: what is still for sale, newest first. This one works without signing in.
- `POST /listings/:id/sold` marks it as sold and answers 200. Only the seller can do that, others get a 4xx.
- A `listing` is `{ id, title, priceCents, sellerId, sold }`.

People chat to agree on a sale. To keep spammers out, two people can only get in touch (start a chat, or be added to one) if at least one of them has ever put up a listing. Sold ones count too.

We want deals to stay on Kram. So before a chat message is stored, new or edited, every email address in it becomes `[email hidden]`. Messages with a link (`http://` or `https://`, however it is capitalised) are refused with a 4xx. A message has at most 2,000 characters. In the chat, people see each other's `displayName` as `members[].name`.

`GET /me` answers `{ id, displayName, country, forSale }`, where `forSale` is how many unsold listings you have. Signed out it is a 401.

## Accounts

JSON everywhere, sessions in a cookie, errors as `{ "error": "..." }`. The apps fetch `GET /auth/csrf-token` first (answers `{ token }` and sets a cookie) and send the token as `x-csrf-token` with every POST under `/auth`.

- `POST /auth/signup` with `email`, `password`, `displayName`, `country`: 201 `{ user: { id, email } }` and signed in. 409 if the email is taken.
- `POST /auth/login` with `email`, `password`: 200 `{ user }` and signed in, or 401. For accounts with two-factor: 200 `{ requiresTotp: true }`, and not signed in until the code was right.
- `POST /auth/totp/verify` with `code`, or `POST /auth/totp/backup` with a backup `code`: finishes that login with 200 `{ user }`, or 401.
- `POST /auth/totp/setup`: 200 `{ secret, setupToken }`, the secret in base32 (SHA-1, 6 digits, 30 seconds). This alone does not turn it on. 401 signed out.
- `POST /auth/totp/enable` with `setupToken`, `code`: 200 `{ backupCodes }`, now it is on. 400 for a wrong code.
- `POST /auth/logout`: 200.
- `GET /auth/session`: 200 `{ user }` or 401.
- `GET /auth/sessions`: 200 `{ sessions: [{ id, createdAt }] }`, your own. `POST /auth/sessions/revoke` with `sessionId` signs that one out.
- `POST /auth/password-reset/request` with `email`: 200, and an email with a link that has `token=<token>` in it.
- `POST /auth/password-reset/confirm` with `token`, `password`: 200 and the new password works, or 400.

## Chat

All of it needs a signed-in user (401 otherwise), and no CSRF token. Success is any 2xx, a refusal any 4xx.

- `POST /chat/conversations` with `emails` and maybe `title`: `{ conversation }`. One email and no title is a chat between two people, and starting it again gives the same one. Everything else is a group and needs a title. Whoever starts a group owns it.
- `GET /chat/conversations`: `{ conversations }`, yours, the latest activity first.
- `GET /chat/conversations/:id/messages`: `{ messages }`, the last 50, oldest first. With `?before=<seq>` the 50 before that number.
- `POST /chat/conversations/:id/messages` with `body`, `clientId`, maybe `replyTo`: `{ message }`. The app makes up the `clientId` (up to 64 letters and digits). When the connection drops it sends the same message with the same `clientId` again.
- `POST /chat/conversations/:id/read` with `seq`: everything up to there is read.
- `POST /chat/conversations/:id/members` with `email`: the owner adds someone, who sees messages from then on and no older ones.
- `DELETE /chat/conversations/:id/members/:userId`: the owner removes someone, or you leave.
- `PATCH /chat/messages/:id` with `body`, and `DELETE /chat/messages/:id`: for your own messages. A deleted one stays in the list with an empty `body` and a `deletedAt`.
- `GET /chat/events`: server-sent events. Each is a `data:` line with JSON, `{ "type": "message", "message": message }` for a new message or `{ "type": "message-changed", "message": message }` after an edit or deletion. Every member gets them right away, the sender too.

A `conversation` is `{ id, title, members: [{ userId, name }], unread, lastMessage }`, a `message` is `{ id, conversationId, seq, senderId, body, replyTo, createdAt, editedAt, deletedAt }`. `seq` grows within a conversation. `replyTo` is null, or `{ id, body }` of the earlier message in the same conversation. More fields and event types are fine.

Thanks!
