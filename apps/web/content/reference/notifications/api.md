---
title: Notifications API
description: In-app inbox, email, push and preferences of the notifications module.
slug: notifications/api
---

Tells people what happened: in an inbox inside your app, and if you want by email and as push on phones and computers. Each person chooses what arrives where. It uses the database you have, and no other service.

```bash
sedim add notifications
sedim add notifications --with email,push   # with these, or add them later
```

It works with Next.js, Express, Hono and Fastify, in TypeScript, with Drizzle or Prisma, on Postgres, MySQL or SQLite, and with MongoDB. It uses Sedim auth, or the login you have: `--with own-users`. The code lands in `src/sedim/notifications` and is yours. The guide next to it, `AGENTS.md`, has the recipes for your stack.

```ts
// src/sedim/notifications/kinds.ts
export const appKinds = {
  comment: { label: 'Comments on your posts' },
  'payment-failed': { label: 'Failed payments', required: true },
} satisfies Kinds

// anywhere on the server
await notifications.send('comment', { to: post.authorId, title: `${name} answered you`, url: `/posts/${post.id}`, key: comment.id })
```

## Functions

| Call | Result |
| --- | --- |
| `notifications.send(kind, { to, title, body?, url?, key?, tag?, live? })` | Puts it into the inbox of everybody in `to`, then sends the emails and pushes. With the same `key` it is in the inbox once per person |
| `notifications.list(userId, before?)` | 30 of them, the newest first, the number of unread ones, and `next` for older ones |
| `notifications.markRead(userId, ids or until)` | Marks some as read, or all up to a time |
| `notifications.settings(userId)`, `setSetting(...)` | What someone gets, and where |
| `notifications.removeUser(userId)` | Removes everything of an account that is deleted |

A kind has a `label`, and if you want `channels` (default: all), `off` (channels that people have to turn on first) and `required` (nobody can turn it off).

## Routes

Mounted at `/notifications`, or `/api/notifications` in Next.js. All are about the signed-in user.

| Request | Body | What it does |
| --- | --- | --- |
| `GET /?before=` | | The inbox |
| `POST /read` | `ids` or `until` | Marks as read |
| `GET /settings`, `POST /settings` | `kind, channel, on` | What arrives where |
| `GET /push`, `POST /push` | `subscription, on?` | Push for this device, if you picked push |
| `GET /unsubscribe`, `POST /unsubscribe` | | The link in emails, if you picked email. It needs no login |

## Screens

`<NotificationBell allUrl="..." />` for your header, and `<Notifications />` with the inbox and the settings, for React. They come styled, in light and dark, or without styles. `useNotifications()` is for a screen of your own.

## Guarantees

- **In the inbox once `send` has returned**, and with a `key` only once, also when your code runs twice at the same time. Emails and pushes follow the key too when the jobs module is installed, for 7 days, and pushes only with the same people in `to`.
- **Emails can be stopped** with a link in each one, after a second click, because mail scanners open every link. The link is signed and works without a login.
- **Links are safe.** Only paths of your app and http addresses are accepted, so `javascript:` never becomes a link.
- **Push only goes to the services of real browsers**, and stops when the session that turned it on ends.

## Together with other modules

It does not matter which module you add first.

- **Jobs:** emails and pushes become background jobs. None is lost when a server stops, and what fails is tried again. Without jobs, each is tried once.
- **Chat:** with push in this module, chat sends its messages through it. People turn push on once for both, and can turn off the messages of the chat in their settings. If chat had push before, each device moves over the next time its owner opens the chat, and gets nothing until then.

## Limits

- Not on Cloudflare Workers.
- An open page looks for new ones every minute, when someone comes back to it, and at once where push is on. There are no live events.
- No digests: ten comments are ten emails. No `List-Unsubscribe` header, which large senders need for Gmail and Yahoo.
- Emails also go to addresses that are not confirmed. The guide says how to change that.
- With jobs, an email or push can arrive twice if a server stops right after sending it. Pushes are tried for about 15 minutes, emails for about 10 hours, then they are given up.
- Entries are removed after 90 days (`keepDays`).
- Tested on one computer, without a real push service or mail provider.
