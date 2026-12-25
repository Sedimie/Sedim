// src/sedim/uploads/config.ts
// Connects uploads to your users, your database and the place where files are kept. What people can upload is in kinds.ts.

// #if sedim-auth
import { resolveConfig } from '../auth/adapters/framework/framework-config.js'
import { validateRequest } from '../auth/adapters/framework/operations.js'
import { authConfig } from '../auth/config.js'
// #endif
// #if own-users
import { uploadUsers } from '../upload-users.js'
// #endif
import { uploadsDb } from '../uploads-adapter.js'
import { DiskFiles, type FileStore } from './files.js'
import { createUploadsHandler } from './handler.js'
import { limitsOf, uploadKinds } from './kinds.js'
// #if s3
import { S3Files } from './s3.js'
// #endif
import { createUploads } from './service.js'
import type { DirectStore } from './types.js'
// #if sedim-auth

const auth = resolveConfig(authConfig)

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
}
// #endif

const folder = process.env['UPLOADS_DIR'] ?? 'upload-files'
// #if disk
/** A folder is right for one server with a disk that stays. */
export const uploadStore: FileStore & Partial<DirectStore> = new DiskFiles(folder)
// #endif
// #if s3
/** Tests keep their files in a folder, so they need no bucket. */
export const uploadStore: FileStore & Partial<DirectStore> = process.env['SEDIM_TEST_OUTBOX'] ? new DiskFiles(folder) : new S3Files()
// #endif

export const uploads = createUploads({ db: uploadsDb, store: uploadStore, kinds: uploadKinds, limitsOf })

export const uploadsHandler = createUploadsHandler({
  uploads,
  store: uploadStore,
  /** Must be the path where the routes are mounted. */
  basePath: '{{API_BASE_PATH}}',
  // #if sedim-auth
  getUserId: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user.id ?? null,
  // #endif
  // #if own-users
  getUserId: uploadUsers.getUserId,
  // #endif
})
