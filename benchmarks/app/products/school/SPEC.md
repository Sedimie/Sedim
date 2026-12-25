# Requirements: Klassenraum, school platform (backend)

Status: final. Stack: Express, Drizzle, SQLite, one production server process. The supplier decides anything not stated here.

## 1. Delivery

1.1 `npm run db:push` creates the tables from the Drizzle schema. `drizzle.config.ts` is part of the delivery.
1.2 `npm start` serves on `PORT`. `npm run typecheck` reports no errors.
1.3 Environment: `PORT`, `DATABASE_URL` (example `file:app.db`), `AUTH_SECRET`, `TEACHER_CODE`, `BLOCKED_WORDS` (comma separated).
1.4 All email is sent with `sendMail` of `src/mailer.ts`, which must not be changed. npm packages may be added.

## 2. People and classes

2.1 Signup requires `name` (1 to 60 characters, not blank) and `code`. The value of `TEACHER_CODE` makes the account a teacher. The code of a class makes it a student of that class. Any other code: 403, no account.
2.2 `GET /me` returns `{ id, name, role, classId }`. `role` is `teacher` or `student`. `classId` is null for teachers. Signed out: 401.
2.3 `POST /classes` `{ name }`, teachers only (students 403): 201 `{ class: { id, name, code } }`. `code` is made by the server and must not be guessable. An invalid name (1 to 60 characters) is 400.
2.4 `POST /classes/:id/homework` `{ text, due }`, only the teacher who made the class (others 4xx): 201 `{ homework: { id, text, due } }`. `text` has 1 to 1000 characters, `due` is an existing calendar date as `YYYY-MM-DD`. Otherwise 400.
2.5 `GET /classes/:id/homework` returns `{ homework }`, earliest due date first. Only for students of the class and the teacher who made it (others 4xx).

## 3. Chat rules

3.1 Teachers may reach everybody. Students may reach teachers and students of their own class, and nobody else. This holds for starting conversations and for adding people, and it is about the person who starts or adds: a teacher may put students of several classes into one group.
3.2 Messages have 1 to 500 characters.
3.3 Words in `BLOCKED_WORDS` are stored as `***`, in new and in edited messages. Only whole words count, upper and lower case are the same.
3.4 `members[].name` is the name from signup.

## 4. Login interface

Requests and answers are JSON. Errors are `{ "error": string }`. The session is held in a cookie. Before its first POST to `/auth`, the client calls `GET /auth/csrf-token` (200 `{ token }` and a cookie). It sends the token as header `x-csrf-token` with each POST to `/auth`.

| Endpoint | Input | Result |
|---|---|---|
| `POST /auth/signup` | `email, password, name, code` | 201 `{ user: { id, email } }` and signed in. 409: email in use |
| `POST /auth/login` | `email, password` | 200 `{ user }` and signed in. 401: wrong. If two-factor is on: 200 `{ requiresTotp: true }`, still signed out |
| `POST /auth/totp/verify` | `code` | Second step of the login. 200 `{ user }`, 401 |
| `POST /auth/totp/backup` | `code` | The same with a backup code. 200 `{ user }`, 401 |
| `POST /auth/totp/setup` | | 200 `{ secret, setupToken }` (base32, SHA-1, 6 digits, 30 seconds), two-factor still off. 401 |
| `POST /auth/totp/enable` | `setupToken, code` | 200 `{ backupCodes }`, two-factor on. 400: wrong code. 401 |
| `POST /auth/logout` | | 200 |
| `GET /auth/session` | | 200 `{ user }`, 401 |
| `GET /auth/sessions` | | 200 `{ sessions: [{ id, createdAt }] }` of this user. 401 |
| `POST /auth/sessions/revoke` | `sessionId` | 200, that session has ended. 401 |
| `POST /auth/password-reset/request` | `email` | 200. An email with a link containing `token=<token>` |
| `POST /auth/password-reset/confirm` | `token, password` | 200, the new password is valid. 400: token not valid |

## 5. Chat interface

Signed-in users only, otherwise 401. No CSRF header. Success is 2xx, refusal is 4xx.

| Endpoint | Input | Result |
|---|---|---|
| `POST /chat/conversations` | `emails, title?` | `{ conversation }` |
| `GET /chat/conversations` | | `{ conversations }` of this user, latest activity first |
| `GET /chat/conversations/:id/messages` | `?before=<seq>` | `{ messages }`: the newest 50, or the 50 before `seq`. Oldest first |
| `POST /chat/conversations/:id/messages` | `body, clientId, replyTo?` | `{ message }` |
| `POST /chat/conversations/:id/read` | `seq` | Read up to `seq` |
| `POST /chat/conversations/:id/members` | `email` | Person added |
| `DELETE /chat/conversations/:id/members/:userId` | | Person removed, or left |
| `PATCH /chat/messages/:id` | `body` | `{ message }` |
| `DELETE /chat/messages/:id` | | Text deleted |
| `GET /chat/events` | | Server-sent events |

5.1 `conversation`: `{ id, title, members: [{ userId, name }], unread, lastMessage }`. `message`: `{ id, conversationId, seq, senderId, body, replyTo, createdAt, editedAt, deletedAt }`. Additional fields are allowed.
5.2 One address without a title is a private conversation. There is one per pair. Everything else is a group and needs a title.
5.3 The person who starts a group is its owner. Only the owner adds and removes. Everybody may leave.
5.4 Added people see messages from that moment on, not earlier ones.
5.5 Everybody edits and deletes their own messages only. A deleted message remains with empty `body` and with `deletedAt`.
5.6 `seq` increases within a conversation. `unread` counts what the user has not read. `lastMessage` is a message or null.
5.7 `replyTo` in a request is the id of an earlier message in the same conversation. In answers it is `{ id, body }` or null.
5.8 `clientId` (up to 64 letters and digits) is chosen by the client. After a lost connection the client repeats the request with the same `clientId`.
5.9 Events are `data:` lines with JSON: `{ "type": "message", "message": message }` and, after an edit or deletion, `{ "type": "message-changed", "message": message }`. All members receive them immediately, including the sender. Further types are allowed.
