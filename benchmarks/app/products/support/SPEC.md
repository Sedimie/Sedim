# Task

Build the backend described below in this project (Express, Drizzle, SQLite): login, chat, and the rules of this product. It is going to production, as one server process.

- `npm run db:push` must create the tables from your Drizzle schema. Add the `drizzle.config.ts` it needs.
- `npm start` must start the server on `PORT`, and `npm run typecheck` must pass.
- Settings come from the environment: `PORT`, `DATABASE_URL` (such as `file:app.db`), `AUTH_SECRET`, `TEAM_DOMAIN`.
- Send every email with `sendMail` from `src/mailer.ts`. Do not change that file.
- You may install npm packages. There is no human to ask, so decide and finish.

## Rules of this product

1. Signup needs a `name` (1 to 60 characters) and `acceptTerms: true`. Otherwise the answer is 400 and no account is made.
2. Every new account gets one email with the subject `Welcome` and their name in the text.
3. People see each other's `name` in the chat (`members[].name`).
4. People whose email is at `TEAM_DOMAIN` are the team. Everyone else is a guest. Team members can start a chat with everyone and add everyone. Guests can only start chats with team members and only add team members.
5. A message has 1 to 1,000 characters. Payment card numbers (13 to 19 digits, also with spaces or dashes between them) are replaced with `[card removed]` before a message is stored, also when it is edited.
6. `GET /me` answers 200 `{ id, email, name, isTeam }`, or 401.

## Login API

Bodies are JSON. Errors are `{ "error": string }` with the status shown. The session is a cookie. A client first calls `GET /auth/csrf-token`, then sends that token in the `x-csrf-token` header on every POST to `/auth`.

| Request | Body | Success | Errors |
|---|---|---|---|
| `GET /auth/csrf-token` | | 200 `{ token }` and a cookie | |
| `POST /auth/signup` | `email, password, name, acceptTerms` | 201 `{ user: { id, email } }`, logged in | 409 email taken, 400 bad input |
| `POST /auth/login` | `email, password` | 200 `{ user }`, logged in. With two-factor on: 200 `{ requiresTotp: true }`, not logged in yet | 401 |
| `POST /auth/totp/verify` | `code` | 200 `{ user }`, completes the login | 401 |
| `POST /auth/totp/backup` | `code` | 200 `{ user }`, completes the login with a backup code | 401 |
| `POST /auth/totp/setup` | | 200 `{ secret, setupToken }`. `secret` is base32 (SHA-1, 6 digits, 30 seconds). Two-factor is not on yet | 401 |
| `POST /auth/totp/enable` | `setupToken, code` | 200 `{ backupCodes }`. Two-factor is on from now | 400 wrong code, 401 |
| `POST /auth/logout` | | 200 | |
| `GET /auth/session` | | 200 `{ user }` | 401 |
| `GET /auth/sessions` | | 200 `{ sessions: [{ id, createdAt }] }`, the user's own | 401 |
| `POST /auth/sessions/revoke` | `sessionId` | 200, that session is logged out | 401 |
| `POST /auth/password-reset/request` | `email` | 200, emails a link that contains `token=<token>` | |
| `POST /auth/password-reset/confirm` | `token, password` | 200, the new password works | 400 bad token |

## Chat API

Bodies are JSON. Any 2xx status means success. Errors are `{ "error": string }` with a 4xx status. Every route needs a logged-in user, or answers 401. The `/chat` routes get no CSRF header.

| Request | Body | Success |
|---|---|---|
| `POST /chat/conversations` | `emails, title?` | `{ conversation }`. One email without a title is one-to-one. Otherwise it is a group and needs a title |
| `GET /chat/conversations` | | `{ conversations }`, the user's own, latest activity first |
| `GET /chat/conversations/:id/messages?before=<seq>` | | `{ messages }`, the newest 50 (before that number, if given), oldest first |
| `POST /chat/conversations/:id/messages` | `body, clientId, replyTo?` | `{ message }` |
| `POST /chat/conversations/:id/read` | `seq` | Marks messages up to that number as read |
| `POST /chat/conversations/:id/members` | `email` | Adds someone to a group |
| `DELETE /chat/conversations/:id/members/:userId` | | Removes someone from a group, or leaves it |
| `PATCH /chat/messages/:id` | `body` | `{ message }` |
| `DELETE /chat/messages/:id` | | Deletes the text |
| `GET /chat/events` | | A server-sent event stream |

- `conversation`: `{ id, title, members: [{ userId, name }], unread, lastMessage }`. `unread` counts messages the user has not read. `lastMessage` is a message or null.
- `message`: `{ id, conversationId, seq, senderId, body, replyTo, createdAt, editedAt, deletedAt }`. `seq` is a number that grows within a conversation. `replyTo` is `{ id, body }` or null. You may add fields.
- Events are `data:` lines with JSON: `{ "type": "message", "message": message }` for a new message and `{ "type": "message-changed", "message": message }` after an edit or deletion. Members get them right away, the sender included. You may add other types.
- Starting a one-to-one conversation with the same person again gives the existing one.
- Whoever starts a group owns it. Only the owner adds and removes people. Everyone can leave.
- Someone who is added to a group later sees messages from then on, not older ones.
- People edit and delete their own messages. A deleted message stays in the list with an empty `body` and a `deletedAt`.
- A message can answer an earlier message of the same conversation: the request has its id in `replyTo`, and the message shows its id and text.
- The client makes a `clientId` for each message, up to 64 letters and digits. After a lost connection it sends the same message with the same `clientId` again.
