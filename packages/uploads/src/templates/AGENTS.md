# Uploads: guide for people and AI agents

People upload files, which are private until you say who else may read them. The routes are mounted at `{{API_BASE_PATH}}`. **What can be uploaded, and who may see it, goes into `kinds.ts`, the only file here you need to change.** This page states everything the module does, so there is no need to open the other files.

Work in this order: add a kind in `kinds.ts`, put the upload button into your form, check the id with `uploads.own` where the form arrives, then run the check (`npx tsx --test {{SRC_DIR}}/sedim/uploads/check.ts`).

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the table. Create it with `npx drizzle-kit push`, or migrate.
// #endif
// #if mongodb
1. The collection `upload_files` and its indexes are made when they are needed.
// #endif
// #if prisma
1. `sedim add` put the model into your Prisma schema. Create the table with `npx prisma migrate dev`.
// #endif
// #if own-users
2. Fill in `getUserId` in `{{SRC_DIR}}/sedim/upload-users.ts`. The module takes every permission from it, so read a checked session there.
// #endif
// #if prisma
// #if mysql
   MySQL takes "Ann" and "ann" for the same id. If yours can differ only in that, run this once: `ALTER TABLE upload_files MODIFY ownerId VARCHAR(191) COLLATE utf8mb4_bin NOT NULL`.
// #endif
// #endif
// #if disk
3. Files are kept in the folder `upload-files`, or the one in `UPLOADS_DIR`. It needs a disk that stays, and one server. For serverless hosts, several servers, or files over about 50 MB: `sedim add uploads --with s3`. Files that are there already have to be copied into the bucket once, under the same names.
// #endif
// #if s3
3. Files are kept in a bucket of S3, Cloudflare R2, MinIO or anything else that speaks the language of S3. Set `S3_BUCKET_URL` (the address with the name of the bucket), `S3_KEY` and `S3_SECRET`, and `S3_REGION` if it is not in the address. The key needs to read, write, delete and list in this bucket, and nothing else.
4. Keep the bucket private, and let browsers upload to it. These are its CORS rules, with the address of your site:

```json
[{ "AllowedOrigins": ["https://yourdomain.com", "http://localhost:3000"], "AllowedMethods": ["GET", "PUT"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600 }]
```

Going back to a folder needs the files copied there once, under the same names. MinIO allows every site by default. If your store refuses the header `If-None-Match`, empty `ONCE` in `s3.ts`. Then someone can swap their own file for another one of the same size, for an hour.
// #endif

## Kinds

```ts
// kinds.ts
export const uploadKinds = {
  avatar: { maxBytes: 2 * 1024 * 1024, types: ['image/png', 'image/jpeg', 'image/webp'], canRead: () => true }, // everybody, also without a login
  invoice: { types: ['application/pdf'], canUpload: userId => isAccountant(userId) },
  // people who can see the post can see its pictures
  picture: { types: ['image/*'], canRead: async (file, userId) => canSeePost(await postWithPicture(file.id), userId) },
} satisfies Kinds

// what one person can have in total. Can look at their plan
export const limitsOf = async (userId: string) => ({ files: 1000, bytes: 1024 ** 3 })
```

- The owner can always read and remove their file. Nobody else can, unless `canRead` says so. It is asked each time, and `userId` is null for visitors without a login.
- A file is at most 10 MB if there is no `maxBytes`.
- `types` is compared with what the browser says. Code of yours that opens a file must not trust it.
- The name of a kind is stored, so keep it once it is in use. Without its kind, only the owner can read a file.
- `files` in `limitsOf` also counts files removed in the last day, so it slows down people who upload and delete without end.

## Upload

// #if nextjs
The page `/uploads` shows the files of the signed-in user. In your own form:

```tsx
import { UploadButton } from '@/sedim/uploads/ui/Uploads'
import { fileUrl } from '@/sedim/uploads/ui/uploads-client'
// #if styled
import '@/sedim/uploads/ui/uploads.css'
// #endif

<UploadButton kind="avatar" accept="image/*" multiple={false} onUploaded={file => setAvatarId(file.id)} />
<img src={fileUrl(avatarId)} alt="" />
```
// #endif
// #if express | hono | fastify
With a React frontend in this project, the components are in its `src/sedim/uploads/Uploads.tsx`: `<UploadButton kind="avatar" multiple={false} onUploaded={file => setAvatarId(file.id)} />` for your forms, and `<Uploads />` for a page with the files of the signed-in user. Do not put that page at `{{API_BASE_PATH}}`: that is the address of the API. `fileUrl(id)` from `uploads-client.ts` is for `src` and `href`.
// #if styled
Import `uploads.css` next to them.
// #endif
Without React, use the routes below.
// #endif

`uploadFile(file, { kind, onProgress, signal })` from `uploads-client.ts` does it without a component, and `useUploads(kind)` from `use-uploads.ts` is for your own screen.

**Then store the id with your own data. It comes from a browser, so ask first if the file is theirs:**

```ts
import { uploads } from './sedim/uploads'

const file = await uploads.own(userId, body.avatarId) // throws an UploadError with status 404 if not
await db.update(profiles).set({ avatarId: file.id }).where(eq(profiles.userId, userId))
```

A file stays until someone removes it. If its row in your tables goes, remove it too.

## In your own code

| | |
|---|---|
| `uploads.own(userId, id)` | the file, if it belongs to this person: `{ id, ownerId, kind, name, type, size, createdAt }` |
| `uploads.readable(userId, id)` | the file, if this person may read it |
| `uploads.bytes(id)` | what is in it. Does not ask who wants it |
| `uploads.add(ownerId, { kind, name, type, bytes })` | stores a file that your code made, such as an export. No limits |
| `uploads.list(userId, { kind, before })` | `{ files, next }`, 30, the newest first |
| `uploads.remove(ownerId, id)` | removes it, for everybody at once |
| `uploads.removeUser(userId)` | removes all files of a person |

When people delete their account, remove their files too:

// #if sedim-auth
```ts
// auth/rules.ts
beforeDelete: async user => (await import('../uploads/config')).uploads.removeUser(user.id), // import it here, not at the top
```
// #endif
// #if own-users
```ts
await uploads.removeUser(userId)
```
// #endif

## Together with other modules

- **jobs**: a job removes every hour what is left of uploads that were never finished, a day after they began. Without jobs, each new upload removes some of it.
- **chat**: has attachments of its own, with its own rules. If uploads keep their files in a bucket, new attachments go there too, and older ones can still be read where they are.

The order of installing does not matter.

## API

JSON in and out. Errors are `{ "error": code }`: 401 signed out, 400 bad input, 403 not allowed, 404 not theirs or not there, 409 storage full or not uploaded, 413 too big. No CSRF token is needed.

An upload has three steps. Nobody can see the file before the last one.

| Request | Body | Answer |
|---|---|---|
| `POST {{API_BASE_PATH}}` | `kind, name, type, size` in bytes | `{ file, direct }` |
| `PUT` to `direct.url` with `direct.headers`, or if `direct` is null `PUT {{API_BASE_PATH}}/:id` with `content-type: application/octet-stream` | the file itself, exactly as long as announced | |
| `POST {{API_BASE_PATH}}/:id/done` | `{}` | `{ file: { id, kind, name, type, size, createdAt } }` |
| `GET {{API_BASE_PATH}}/:id` | | the file, or a redirect to it that works for 5 minutes |
| `GET {{API_BASE_PATH}}?kind=&before=<next>` | | `{ files, next }`, their own, 30, the newest first |
| `DELETE {{API_BASE_PATH}}/:id` | | `{ ok }` |

Pictures (PNG, JPEG, GIF, WebP, AVIF), videos (MP4, WebM) and sound open in the browser. Everything else is downloaded, also SVG and HTML, because they could run scripts. A browser may show a file for 4 more minutes after someone lost the right to read it.
