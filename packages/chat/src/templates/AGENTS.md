# Chat: guide for people and AI agents

Chat is installed and wired: the routes are mounted at `{{API_BASE_PATH}}` and use the login of this project. **Your product's rules go into `rules.ts`, the only file here you need to change.** This page states every route, answer and limit, so there is no need to open the other files. They held against all 26 attacks of Sedim's chat benchmark, and 20,000 deliveries to 100 people without a loss.

Work in this order: compare what you need with this page, write `rules.ts`, then test your rules with `startApp` from the auth guide, and at the end run its check of the finished app (`npx tsx --test {{SRC_DIR}}/sedim/*/check.ts`). Open another file only when an answer differs from this page.

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the tables. Create them with `npx drizzle-kit push`, or migrate.
// #endif
// #if mongodb
1. The collections (`chat_*`) and their indexes are made when they are needed.
// #endif
// #if prisma
1. `sedim add` put the models into your Prisma schema. Create the tables with `npx prisma migrate dev`.
// #endif
// #if own-users
2. Fill in the three functions in `{{SRC_DIR}}/sedim/chat-users.ts`: who is signed in, and how to find someone by id and by email. Chat takes every permission from `getUserId`, so read a checked session there. Notifications and `sedim check` for chat need Sedim auth.
// #endif

## Where to change what

| You want | Do this |
|---|---|
| Decide who may talk to whom, filter or refuse messages, turn blocking off, change limits | `rules.ts` |
| Show profile names instead of the first part of the email | `nameOf` in `rules.ts` |
| Change the look | `ui/chat.css` (a themed chat takes its colors from `auth/ui/tokens.css`), or build your own screen on `useChat()` from `ui/use-chat.ts` |
| Add a route of your own | In your app. Import `chatDb` from `../chat-adapter` to read chat data |
| Keep attachments elsewhere than in a folder | `files` in `config.ts`, see below. Several servers and serverless need this |
| Remove a deleted account from chat | `beforeDelete` in `auth/rules.ts`, see below |
| Run on several servers | `REDIS_URL` and `RedisBus` in `config.ts`, or run `sedim add chat --with redis` |

Leave `service.ts`, `handler.ts`, `bus.ts` and `db.ts` alone. They hold the access checks. If a change really needs them, edit the few lines, never rewrite the file.

## Rules

```ts
import { ChatError, type ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => (await profileOf(id)).name, // stored when someone joins a conversation
  // messageLength counts what people type, not what beforeSend returns
  limits: { messageLength: 4000, members: 256, sendsPerMinute: 60, invitesPerHour: 100, fileBytes: 10_485_760, filesPerMessage: 10, uploadsPerHour: 60 }, // these are the defaults
  reactions: true, // emoji on messages. The default. false answers 404
  ownersDelete: true, // group owners may delete messages of others. The default
  blocking: true, // people may block each other in one-to-one chats. The default. false answers 404
  // false looks to the sender as if that person has no account
  mayTalk: (me, other) => me.email.split('@')[1] === other.email.split('@')[1],
  // return the text to store, or refuse. Runs for new messages and edits
  // `files` are the attachments, { name, type, size }. With files, `body` may be empty
  beforeSend: ({ userId, conversation, body, files }) => {
    if (body.includes('http')) throw new ChatError(403, 'no-links')
    return body
  },
  // once after each new message, for push notifications or emails. An error here does not fail the message
  afterSend: async ({ message, conversation, to }) => {
    await notify(to, { title: conversation.title ?? 'New message', body: message.body }) // `to` is everyone else in it
  },
}
```

All of them may be async, so they can look into your own tables.

`chat` from `config.ts` does everything the routes do, for your own code, and takes the id of the acting user first. When people delete their account, take them out of chat too, in `auth/rules.ts`. This leaves their conversations, empties their messages and removes their files:

```ts
beforeDelete: async user => (await import('../chat/config')).chat.removeUser(user.id), // import it here, not at the top
```

Attachments are kept in `CHAT_FILES_DIR`, by default the folder `chat-files`. If the module `uploads` is installed with a bucket (`sedim add uploads --with s3`), new ones go there, and older ones are still read from the folder. Without that module, for S3 or anything that speaks its language, `npm install aws4fetch` and set in `config.ts`:

```ts
const s3 = new AwsClient({ accessKeyId: process.env.S3_KEY!, secretAccessKey: process.env.S3_SECRET! })
async function bucket(method: string, id: string, body?: Uint8Array<ArrayBuffer>) {
  const res = await s3.fetch(`${process.env.S3_BUCKET_URL}/${id}`, { method, body })
  if (!res.ok && res.status !== 404) throw new Error(`S3: ${res.status}`)
  return res
}
// in chatConfig
files: {
  save: async (id, bytes) => void (await bucket('PUT', id, new Uint8Array(bytes))),
  read: async id => { const res = await bucket('GET', id); return res.ok ? new Uint8Array(await res.arrayBuffer()) : null },
  remove: async id => void (await bucket('DELETE', id)),
},
```

// #if push
**Notifications:** `PushButton` in the chat screen turns them on per device. A click on one opens `/chat`: change `page` in `config.ts` if your page is elsewhere. They need HTTPS (or localhost), and on iPhones the site has to be on the home screen. They stop when the session ends, and there is nothing to set up. Without the button, call `setPush(true)` from `ui/chat-client.ts` on a click.

// #endif
If the module `notifications` is installed with push, chat sends through it, whichever came first. People can turn off "Chat messages" in its settings, and with the module `jobs` a failed push is tried again.

## API

JSON in and out. The user comes from the session cookie. Errors are `{ "error": code }`: 401 signed out, 400 bad input, 403 not allowed, 404 not theirs or not there, 413 too long, 429 too many. No CSRF header is needed: the routes check that a body is `content-type: application/json`, except for uploads. `DELETE` needs neither body nor type. Mount the chat routes as they are, without a check of your own in front.

| Request | Body | Answer |
|---|---|---|
| `GET {{API_BASE_PATH}}/conversations?before=<updatedAt>` | | `{ me, conversations }`, 50, latest activity first |
| `POST {{API_BASE_PATH}}/conversations` | `emails, title?, announcement?` | `{ conversation }` |
| `GET {{API_BASE_PATH}}/conversations/:id` | | `{ conversation }` |
| `GET {{API_BASE_PATH}}/conversations/:id/messages?before=<seq>&after=<seq>` | | `{ messages }`, 50, oldest first |
| `POST {{API_BASE_PATH}}/conversations/:id/messages` | `body, clientId, replyTo?, files?` | `{ message }`. `files` are ids of uploads, and then `body` may be empty |
| `POST {{API_BASE_PATH}}/conversations/:id/files` | the file itself | `{ file: { id, name, type, size } }`. Headers: `x-file-name` (URI encoded, needed), `x-file-type`, `content-type: application/octet-stream` |
| `GET {{API_BASE_PATH}}/files/:id` | | the file. Images are shown, everything else is downloaded |
| `POST {{API_BASE_PATH}}/conversations/:id/read` | `seq` | `{ ok }` |
| `POST {{API_BASE_PATH}}/conversations/:id/typing` | | `{ ok }` |
| `POST {{API_BASE_PATH}}/conversations/:id/members` | `email` | `{ ok }` |
| `DELETE {{API_BASE_PATH}}/conversations/:id/members/:userId` | | `{ ok }`, removes someone or leaves |
| `PATCH {{API_BASE_PATH}}/messages/:id` | `body` | `{ message }` |
| `DELETE {{API_BASE_PATH}}/messages/:id` | | `{ message }` |
| `POST {{API_BASE_PATH}}/messages/:id/reactions` | `emoji` | `{ ok }` |
| `DELETE {{API_BASE_PATH}}/messages/:id/reactions/:emoji` | | `{ ok }`, takes back your own |
| `GET {{API_BASE_PATH}}/search?text=&conversation=&before=<next>` | | `{ messages, next }`, 50, newest first, only what this person may see |
| `GET, POST {{API_BASE_PATH}}/blocks`, `DELETE {{API_BASE_PATH}}/blocks/:userId` | `userId` | `{ blocked }` or `{ ok }` |
| `GET {{API_BASE_PATH}}/events` | | server-sent events |
// #if push
| `GET {{API_BASE_PATH}}/push` | | `{ publicKey }` for `pushManager.subscribe` |
| `POST {{API_BASE_PATH}}/push` | `subscription, on?` | `{ ok }`. `on: false` turns it off for this device |
// #endif

- **conversation:** `{ id, title, isDirect, announcement, lastSeq, updatedAt, unread, members: [{ userId, name, role, lastReadSeq }], lastMessage }`
- **message:** `{ id, conversationId, seq, senderId, clientId, body, replyTo: { id, senderId, body } | null, files: [{ id, name, type, size }], reactions: [{ emoji, userIds }], createdAt, editedAt, deletedAt }`
- **events** are `data:` lines: `{ type: 'message' | 'message-changed', message }`, `{ type: 'reaction', conversationId, messageId, userId, emoji, on }`, `{ type: 'read', conversationId, userId, seq }`, `{ type: 'typing', conversationId, userId }`, `{ type: 'conversation' | 'left', conversationId }`

## How far it scales

Count deliveries: messages a second, times the people who get each one. One server process carries about 4,000 a second. Open streams cost little.

| People online | What you need | Measured, in groups of 50 |
|---|---|---|
| Up to about 5,000 | One server | 100 messages a second, half delivered within 14 ms |
| 10,000 | `--with redis`, 3 servers behind any load balancer (no sticky sessions), Postgres | 400 messages a second, half within 19 ms |
| 30,000 | The same with 6 servers | 300 messages a second, half within 0.2 seconds. At 800 the servers were full and it took 2 to 3 seconds |
| 100,000 and more | Not measured. Add servers by the rule above, and watch the database | |

No message was lost in any of these. Servers, database and test shared one 16-core computer, so your numbers will differ.

Groups have 256 people at most. `limits.members` raises that: an announcement to 5,000 people took 185 ms, but `members` in every answer grows with it. Streams stay open, so on serverless hosts they end at the time limit, and the browser connects again.

## What it already does

- One email without a title opens the one-to-one chat of that pair, always the same one. Anything else is a group. With `announcement: true` only the owner writes.
- Only the owner adds and removes people. Everyone can leave, and then the oldest member owns the group.
- People see messages from when they joined, also in answers and edits. Outsiders get 404.
- People edit and delete their own messages. Group owners delete any, unless `ownersDelete` is false. A deleted message stays in the list without its text.
- `clientId` is 1 to 64 letters, digits, `-` or `_`. The same one sent again stores one message. Numbers (`seq`) grow by one, so a client can see that it missed something.
- Attachments can be read by the people who can read their message, and go when it is deleted. Pages and SVGs from others never open in the browser. Uploads that are never sent are removed after a day.
- Limits on messages, uploads, invitations and open streams. Streams end after signing out.

Sedim's own tests cover all of this, so test only your rules.
