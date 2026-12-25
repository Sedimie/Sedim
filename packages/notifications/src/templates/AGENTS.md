# Notifications: guide for people and AI agents

Tells people what happened, in an inbox inside your app and, if chosen, by email and by push on phones and computers. The routes are mounted at `{{API_BASE_PATH}}`. **What you tell people about goes into `kinds.ts`, the only file here you need to change.** This page states everything the module does, so there is no need to open the other files.

Work in this order: add a kind in `kinds.ts`, call `notifications.send` where it happens, put the bell into your header, then run the check (`npx tsx --test {{SRC_DIR}}/sedim/notifications/check.ts`).

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the tables. Create them with `npx drizzle-kit push`, or migrate.
// #endif
// #if mongodb
1. The collections (`notification_*`) and their indexes are made when they are needed.
// #endif
// #if prisma
1. `sedim add` put the models into your Prisma schema. Create the tables with `npx prisma migrate dev`.
// #endif
// #if own-users
2. Fill in the functions in `{{SRC_DIR}}/sedim/notification-users.ts`. The module takes every permission from `getUserId`, so read a checked session there. Set `NOTIFICATIONS_SECRET` and `APP_URL`.
// #endif
// #if sedim-auth
// #if email
2. Emails go out the way those of auth do: with the `SMTP_*` variables, or `sendEmail` in `auth/rules.ts`. Links in them start with `APP_URL`.
// #endif
// #endif

Not chosen yet, and wanted now? `sedim add notifications --with email,push` adds it to what is here.

## Send

```ts
// kinds.ts
export const appKinds = {
  comment: { label: 'Comments on your posts' }, // everywhere, and people can turn each channel off
  'weekly-news': { label: 'Weekly news', channels: ['email'], off: ['email'] }, // email only, and only for those who turn it on
  'payment-failed': { label: 'Failed payments', required: true }, // nobody can turn it off
} satisfies Kinds
```

```ts
import { notifications } from './sedim/notifications'

await notifications.send('comment', {
  to: post.authorId, // or a list of ids
  title: `${name} answered you`,
  body: comment.text,
  url: `/posts/${post.id}#${comment.id}`, // a path of your app, or https://...
  key: comment.id, // with the same key it is in the inbox once per person, also when your code runs twice
})
```

- `await` it. Once it returns, it is in the inbox of everybody in `to`.
- It does not check who may see what. Pass only the people who may, and leave out the one who did it.
- The name of a kind is stored, so keep it once it is in use. `label` can change.
- `title` is cut at 200 characters, `body` at 5,000, and push shows the first 200. Both are plain text.
- `key` also keeps emails and pushes from going out twice, but only with the module `jobs`, for 7 days, and for pushes only with the same people in `to`.
- A path in `url` is opened on `APP_URL` in emails. If your pages are on another address than that, pass the full one.
- For thousands of people, or to send later, call it in a background job (`sedim add jobs`), with a `key`.
// #if push
- `tag`: on phones and computers, a newer push with the same tag takes the place of the older one, such as one per conversation.
// #endif

When people delete their account, remove their notifications too:

// #if sedim-auth
```ts
// auth/rules.ts
beforeDelete: async user => (await import('../notifications')).notifications.removeUser(user.id), // import it here, not at the top
```
// #endif
// #if own-users
```ts
await notifications.removeUser(userId)
```
// #endif

## Show

// #if nextjs
The page is `/notifications`. Put the bell into your header, where `allUrl` is the address of that page:

```tsx
import { NotificationBell } from '@/sedim/notifications/ui/Notifications'
// #if styled
import '@/sedim/notifications/ui/notifications.css'
// #endif

<NotificationBell allUrl="/notifications" />
```
// #endif
// #if express | hono | fastify
With a React frontend in this project, the components are in its `src/sedim/notifications/Notifications.tsx`: `<NotificationBell allUrl="/inbox" />` for your header, and `<Notifications />` for a page of its own, with the inbox and the settings. Do not put that page at `{{API_BASE_PATH}}`: that is the address of the API.
// #if styled
Import `notifications.css` next to them.
// #endif
Without React, use the routes below.
// #endif

Build your own screen on `useNotifications()` from `use-notifications.ts`. An open page looks for new ones every minute, when someone comes back to it, and at once where push is on.
// #if email

## Email

The look is in `email.ts`. Each email has a link that stops this kind, without a login, after one more click. Kinds with `required` have none. To write only to confirmed addresses, return null for the others in `findUserById` in `config.ts`.
// #endif
// #if push

## Push

People turn it on once in each browser, with the button in the settings (`PushSwitch`, or `setPush(true)` from `notifications-client.ts` on a click). It needs HTTPS or localhost, and on iPhones the site has to be on the home screen. It stops when the session ends. `public/push-sw.js` shows it. A site has one such worker: if you have your own, copy the two listeners into it.
// #endif

## Together with other modules

- **jobs**: emails and pushes become background jobs. None is lost when a server stops, and what fails is tried again, emails for about 10 hours and pushes for 15 minutes. An email can then arrive twice, if the server stops right after sending it. Without jobs, each is tried once by the server that sends it.
- **chat**: with push here, chat sends its messages through this module as the kind `chat.message`, to the same devices. They are not in the inbox, because chat has its own. If people had turned on push in the chat before, each device moves over the next time they open the chat, and gets nothing until then.
// #if sedim-auth
- **auth**: login links and notices about the account are not notifications. Auth sends them itself, and nobody can turn them off.
// #endif

The order of installing does not matter.

## API

JSON in and out, always about the signed-in user. Errors are `{ "error": code }`: 401 signed out, 400 bad input, 403 for a kind that is required, 404 not there. `POST` needs `content-type: application/json`, and no CSRF header.

| Request | Body | Answer |
|---|---|---|
| `GET {{API_BASE_PATH}}?before=<next>` | | `{ notifications: [{ id, kind, title, body, url, createdAt, readAt }], unread, next }`, 30, the newest first |
| `POST {{API_BASE_PATH}}/read` | `ids`, or `until`: the `createdAt` of the newest one shown | `{ ok }` |
| `GET {{API_BASE_PATH}}/settings` | | `{ settings: [{ kind, label, required, channels: [{ channel, isOn }] }] }` |
| `POST {{API_BASE_PATH}}/settings` | `kind, channel, on` | `{ ok }` |
// #if push
| `GET {{API_BASE_PATH}}/push` | | `{ publicKey }` for `pushManager.subscribe` |
| `POST {{API_BASE_PATH}}/push` | `subscription, on?` | `{ ok }`. `on: false` turns it off for this device |
// #endif
// #if email
| `GET, POST {{API_BASE_PATH}}/unsubscribe?token=` | | A page that asks, and one that says it is done. No login |
// #endif

On the server, `notifications.list(userId)`, `markRead`, `settings` and `setSetting` do the same.

Entries are removed after 90 days: `keepDays` in `createNotifications` in `config.ts` changes that. In the inbox, a `key` is remembered as long.
