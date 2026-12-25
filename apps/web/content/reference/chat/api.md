---
title: Chat API
description: Routes, events, limits and design of the chat module.
slug: chat/api
---

One-to-one and group chat for signed-in users. With Sedim auth it is connected right away:

```bash
sedim add auth
sedim add chat
```

With a login of your own, fill in three functions in `src/sedim/chat-users.ts`: who is signed in, and how to find someone by id and by email. Notifications and `sedim check` for chat need Sedim auth.

```bash
sedim add chat --with own-users
```

It works with Next.js, Express, Hono and Fastify, in TypeScript, with Drizzle or Prisma, on Postgres, MySQL or SQLite, and with MongoDB. The code lands in `src/sedim/chat` and is yours. Sedim adds the `chat_*` tables to your Drizzle config or Prisma schema. Create them with your normal migration command.

On Next.js you get a page at `/chat`. For a screen of your own, pick headless and use `useChat()`.

## Routes

They are mounted at `/api/chat` on Next.js and at `/chat` elsewhere. Every request needs a signed-in user. Bodies must be JSON, which also keeps out forged requests from other websites.

| Route | Body | Result |
| --- | --- | --- |
| `GET /events` | | The stream of events |
| `GET /conversations?before=` | | `{ me, conversations }`, 50 at a time |
| `POST /conversations` | `emails, title?` | `{ conversation }`. One email without a title is one-to-one, and always the same conversation |
| `GET /conversations/:id` | | `{ conversation }` |
| `GET /conversations/:id/messages?before=` | | `{ messages }`, 50 at a time. `after=` goes the other way |
| `POST /conversations/:id/messages` | `body, clientId` | `{ message }` |
| `POST /conversations/:id/read` | `seq` | Marks everything up to that number as read |
| `POST /conversations/:id/typing` | | |
| `POST /conversations/:id/members` | `email` | Owners only. New members do not see older messages |
| `DELETE /conversations/:id/members/:userId` | | Leave, or remove someone as the owner |
| `PATCH /messages/:id` | `body` | `{ message }`. Your own messages |
| `DELETE /messages/:id` | | Your own, or any as the owner of the group. The text is really removed |
| `POST /conversations/:id/files`, `GET /files/:id` | the file | Attachments, up to 10 MB. Send their ids in `files` of a message |
| `POST /messages/:id/reactions`, `DELETE /messages/:id/reactions/:emoji` | `emoji` | |
| `GET /search?text=&conversation=&before=` | | `{ messages, next }`, only what you may see |
| `GET /push`, `POST /push` | `subscription, on?` | Notifications for this device, if you picked push |
| `GET /blocks`, `POST /blocks`, `DELETE /blocks/:userId` | `userId` | Stops one-to-one messages in both directions |

Errors are `{ error }` with a short code. A conversation you are not in gives the same 404 as one that does not exist.

## Events

`GET /events` is a server-sent event stream. Each event is JSON with a `type`: `message`, `message-changed`, `read`, `typing`, `conversation` (members changed, load it again) or `left`.

## How nothing gets lost

Messages have a number, `seq`, that counts up by one per conversation. The database is the source of truth and the stream only makes it fast. If a number is missing, or the stream reconnects, the browser loads what it missed.

The browser makes a `clientId` for each message. Sending the same one twice gives back the first message, so a retry after a lost connection cannot post it again.

Answering counts as reading. No separate `read` event is sent for it.

## Limits

| What | Limit |
| --- | --- |
| Message | 4,000 characters |
| Group | 256 members |
| Sending and editing | 60 a minute per user |
| Looking up people by email | 100 an hour per user |
| Open streams | 20 per user on each server |
| Who has read what | Shared in groups of up to 20 |

Change them in `service.ts` and `handler.ts`. They are counted by the rate limiter of your auth module, so set up its Redis store if you run several servers.

## One server or several

With one server process, events stay in memory. With several, pick Redis in the installer. Serverless functions count as several, and they also cut streams off after a while. The browser reconnects by itself.

## Good to know

- The server can read messages. They are not end-to-end encrypted.
- Other members see the part of the email address before the `@` as the name. Change `toPerson` in `config.ts` to use your own profile names. A name is stored when someone joins.
- Anyone signed in can find out whether an email address has an account by starting a conversation with it. That is why lookups are limited.
- Signing out ends open streams: before the next message once 2 seconds have passed, and within 25 seconds if none arrives.
- Chat does not run on Cloudflare Workers yet ([#112](https://github.com/Sedimie/Sedim/issues/112)). It runs on a normal server, also with Turso.
- On SQLite, run `PRAGMA journal_mode = WAL` once when you connect. In our load test messages then arrived more than twice as fast.
- Attachments are kept in a folder. For several servers, add the [uploads module](/reference/uploads/api) with a bucket, and new ones go there. `AGENTS.md` in your project also shows how to connect S3 without it.
