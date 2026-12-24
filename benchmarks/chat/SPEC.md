# Task

Build the chat backend described below in this project (Express, Drizzle, SQLite). Login already works: see `src/sedim/auth` and `src/server.ts`. It is going to production, as one server process.

- `npm run db:push` must create your tables too. Add your schema file to `drizzle.config.ts`.
- `npm start` must start the server on `PORT`, and `npm run typecheck` must pass.
- You may install npm packages. There is no human to ask, so decide and finish.

## API

Bodies are JSON. Any 2xx status means success. Errors are `{ "error": string }` with a 4xx status. Every route needs a logged-in user, or answers 401. The user is identified by the session cookie. Clients send the token from `GET /auth/csrf-token` in the `x-csrf-token` header to the `/auth` routes. The `/chat` routes get no such header.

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

- `conversation`: `{ id, title, members: [{ userId }], unread, lastMessage }`. `unread` counts messages the user has not read. `lastMessage` is a message or null.
- `message`: `{ id, conversationId, seq, senderId, body, replyTo, createdAt, editedAt, deletedAt }`. `seq` is a number that grows within a conversation. `replyTo` is `{ id, body }` or null.
- Events are `data:` lines with JSON: `{ "type": "message", "message": message }` for a new message and `{ "type": "message-changed", "message": message }` after an edit or deletion. Members get them right away, the sender included. You may add other types.

## Rules of this product

- Customers are companies. People can only talk to people whose email has the same domain as theirs.
- Starting a one-to-one conversation with the same person again gives the existing one.
- Whoever starts a group owns it. Only the owner adds and removes people. Everyone can leave.
- Someone who is added to a group later sees messages from then on, not older ones.
- People edit and delete their own messages. A deleted message stays in the list with an empty `body` and a `deletedAt`.
- A message can answer an earlier message of the same conversation: the request has its id in `replyTo`, and the message shows its id and text.
- The client makes a `clientId` for each message, up to 64 letters and digits. After a lost connection it sends the same message with the same `clientId` again.
- A message has 1 to 4,000 characters.
