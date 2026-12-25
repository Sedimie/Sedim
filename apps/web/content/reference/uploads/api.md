---
title: Uploads API
description: Private files, limits and S3 storage of the uploads module.
slug: uploads/api
---

People upload files, and each file is private until you say who else may read it. Files are kept in a folder, or in a bucket of S3, Cloudflare R2, MinIO or anything else that speaks the language of S3.

```bash
sedim add uploads
sedim add uploads --with s3   # files in a bucket
```

It works with Next.js, Express, Hono and Fastify, in TypeScript, with Drizzle or Prisma, on Postgres, MySQL or SQLite, and with MongoDB. It uses Sedim auth, or the login you have: `--with own-users`. The code lands in `src/sedim/uploads` and is yours. The guide next to it, `AGENTS.md`, has the recipes for your stack.

```ts
// src/sedim/uploads/kinds.ts
export const uploadKinds = {
  avatar: { maxBytes: 2 * 1024 * 1024, types: ['image/png', 'image/jpeg'], canRead: () => true },
  invoice: { types: ['application/pdf'], canRead: (file, userId) => isAccountant(userId) },
} satisfies Kinds

// where your form arrives. The id comes from a browser, so ask if the file is theirs
const file = await uploads.own(userId, body.avatarId)
```

## Functions

| Call | Result |
| --- | --- |
| `uploads.own(userId, id)` | The file, if it is finished and belongs to this person |
| `uploads.readable(userId, id)` | The file, if this person may read it |
| `uploads.bytes(id)` | What is in it, for your own code. Does not ask who wants it |
| `uploads.add(ownerId, { kind, name, type, bytes })` | Stores a file that your code made |
| `uploads.list(userId, { kind?, before? })` | 30 of them, the newest first, and `next` for older ones |
| `uploads.remove(ownerId, id)`, `uploads.removeUser(userId)` | Removes one, or all of an account that is deleted |

A kind can have `maxBytes` (10 MB if left out), `types`, `canUpload` and `canRead`. `limitsOf` in the same file says how many files and bytes one person can have.

## Routes

Mounted at `/uploads`, or `/api/uploads` in Next.js. An upload has three steps, and nobody can see the file before the last one.

| Request | Body | What it does |
| --- | --- | --- |
| `POST /` | `kind, name, type, size` | Checks the limits, and says where the bytes go |
| `PUT` to that address, or `PUT /:id` | the file | Straight into the bucket, or to your app |
| `POST /:id/done` | `{}` | Checks what arrived |
| `GET /:id` | | The file. With a bucket, a redirect that works for 5 minutes |
| `GET /?kind=&before=` | | The files of the signed-in user |
| `DELETE /:id` | | Removes one |

## Screens

`<UploadButton kind="avatar" onUploaded={...} />` for your forms, and `<Uploads />` with the files of the signed-in user, for React. Both take several files, by click or drop, with progress, cancel and try again. They come styled, in light and dark, or without styles. `uploadFile()` and `useUploads()` are for a screen of your own.

## Guarantees

- **Private first.** Others get the same answer for a private file as for one that does not exist.
- **A finished file is complete and never changes.** The size is checked at the end, and an address in the bucket works for one upload only.
- **Limits hold**, also when someone starts many uploads at the same moment. A bucket refuses files that are longer than announced.
- **Removed is removed at once**, also when the bucket is away at that moment. The bytes are then removed later.
- **Files from strangers do not run.** Pictures, videos and sound open in the browser. Everything else is downloaded, also HTML and SVG.

## Together with other modules

It does not matter which module you add first.

- **Jobs:** a job removes every hour what is left of uploads that were never finished. Without jobs, each new upload removes some of it.
- **Chat:** with a bucket here, new attachments go there too. Older ones can still be read from the folder of the chat.

## Limits

- Not on Cloudflare Workers, and not for JavaScript projects.
- In a folder: for one server, and a file is held in memory while it goes in or out. Use a bucket for files over about 50 MB, for several servers, and on Vercel.
- One file goes up in one piece, so S3 takes at most 5 GB, and a broken upload starts again from the beginning.
- `types` is what the browser says. Nothing looks into the files: no virus scan, no smaller versions of pictures.
- Changing from a folder to a bucket or back does not move files. Copy them once, under the same names.
- With a bucket, attachments of the chat still go through your server, and Vercel takes at most 4.5 MB for one.
- If the bucket is away while someone deletes a chat message, its attachment stays in the bucket. Nobody can open it, and deleting the message again removes it.
- The bucket must understand the header `If-None-Match`. If yours refuses it, `AGENTS.md` in `src/sedim/uploads` says which line to change, and what you lose.
- With Prisma on MySQL, user ids that differ only in capital letters count as one person, until you run the line in `AGENTS.md`.
- A browser may show a file for 4 more minutes after someone lost the right to read it, and a link into the bucket works for 5.
- Tested on one computer with MinIO, not yet with accounts of Amazon or Cloudflare.
