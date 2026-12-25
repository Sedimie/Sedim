// src/sedim/uploads/service.ts
// The rules of uploads: who may store what, and who may read it.

import { randomUUID } from 'node:crypto'
import type { FileStore } from './files.js'
import type { DirectStore, UploadedFile, UploadsDb } from './types.js'

export const PAGE_SIZE = 30
const DAY = 86_400_000
const BATCH = 20
const MAX_BYTES = 10 * 1024 * 1024

export interface Kind {
  /** Of one file. 10 MB if left out. */
  maxBytes?: number
  /** Such as ['application/pdf', 'image/*']. Any if left out. It is what the browser says, so it stops mistakes, not attacks. */
  types?: string[]
  /** Who may upload. Everybody who is signed in, if left out. */
  canUpload?(userId: string): boolean | Promise<boolean>
  /** Who may read it besides its owner. `userId` is null without a login. Nobody if left out. */
  canRead?(file: UploadedFile, userId: string | null): boolean | Promise<boolean>
}
export type Kinds = Record<string, Kind>

export interface UploadsConfig {
  db: UploadsDb
  store: FileStore & Partial<DirectStore>
  kinds: Kinds
  /** What one person can have in total. */
  limitsOf(userId: string): Limits | Promise<Limits>
}
export interface Limits {
  files: number
  bytes: number
}

export class UploadError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}
const notFound = () => new UploadError(404, 'not-found')

/** What the browser gets to know. */
export type FileView = Omit<UploadedFile, 'ownerId' | 'state'>
export const toView = ({ ownerId: _, state: __, ...file }: UploadedFile): FileView => file

export function createUploads({ db, store, kinds, limitsOf }: UploadsConfig) {
  const kindOf = (name: string): Kind | undefined => (Object.hasOwn(kinds, name) ? kinds[name] : undefined)

  function draft(ownerId: string, kind: string, name: string, fullType: string, size: number): UploadedFile {
    const type = fullType.split(';')[0]!.trim() // a recording is audio/webm;codecs=opus
    // through a buffer, because half an emoji can neither be stored nor sent
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they have no place in a file name
    const cleaned = Buffer.from(name).toString().replace(/[\u0000-\u001f\u007f/\\]/g, '').trim()
    if (!cleaned) throw new UploadError(400, 'file-name-required')
    return {
      id: randomUUID(),
      ownerId,
      kind,
      name: [...cleaned].slice(0, 180).join(''), // Prisma on MySQL has room for 191
      type: /^[\w.+-]{1,50}\/[\w.+-]{1,100}$/.test(type) ? type.toLowerCase() : 'application/octet-stream',
      size,
      state: 'pending',
      createdAt: new Date(),
    }
  }

  async function ownRow(userId: string, id: string): Promise<UploadedFile> {
    const file = await db.find(id)
    if (file?.ownerId !== userId) throw notFound()
    return file
  }

  /** Removes the bytes. The row goes once no upload to its address can still be on the way. */
  async function purge(files: UploadedFile[]): Promise<void> {
    const failed: unknown[] = []
    for (let i = 0; i < files.length; i += BATCH) {
      const answers = await Promise.allSettled(
        files.slice(i, i + BATCH).map(async ({ id, createdAt }) => {
          await store.remove(id)
          if (createdAt.getTime() < Date.now() - DAY) await db.delete(id)
        }),
      )
      for (const answer of answers) if (answer.status === 'rejected') failed.push(answer.reason)
    }
    // at the end, so one file that cannot be removed does not hold up the others
    if (failed.length > 0) throw new Error(`${failed.length} files could not be removed`, { cause: failed[0] })
  }
  // the files are gone for everybody already, and cleanUp tries again
  const purgeOrLater = (files: UploadedFile[]) => purge(files).catch(err => console.error('[sedim/uploads] will be tried again', err))

  /** Removes what was never finished, and what could not be removed before. */
  async function cleanUp(most = 1000): Promise<void> {
    const createdBefore = new Date(Date.now() - DAY)
    await db.discard({ unfinishedBefore: createdBefore })
    await purge(await db.listRemoved({ createdBefore, limit: most }))
  }

  async function finish(file: UploadedFile): Promise<UploadedFile> {
    if (file.state === 'pending') {
      const size = store.size ? await store.size(file.id) : ((await store.read(file.id))?.byteLength ?? null)
      if (size === null) throw new UploadError(409, 'not-uploaded')
      if (size !== file.size) throw new UploadError(400, 'wrong-size')
      await db.finish(file.id)
    }
    // read again, because it can have been removed meanwhile
    const now = await db.find(file.id)
    if (now?.state !== 'ready') throw notFound()
    return now
  }

  return {
    cleanUp,

    /** The first step of an upload. `direct` says where the bytes go, or is null if they come to this app. */
    async start(userId: string, input: { kind: string; name: string; type: string; size: number }): Promise<{ file: UploadedFile; direct: { url: string; headers: Record<string, string> } | null }> {
      const kind = kindOf(input.kind)
      if (!kind) throw new UploadError(400, 'unknown-kind')
      if (kind.canUpload && !(await kind.canUpload(userId))) throw new UploadError(403, 'not-allowed')
      const file = draft(userId, input.kind, input.name, input.type, input.size)
      const isAllowed = (type: string) => (type.endsWith('/*') ? file.type.startsWith(type.slice(0, -1)) : file.type === type)
      if (kind.types && !kind.types.some(isAllowed)) throw new UploadError(400, 'type-not-allowed')
      if (!Number.isSafeInteger(file.size) || file.size < 1) throw new UploadError(400, 'file-empty')
      if (file.size > (kind.maxBytes ?? MAX_BYTES)) throw new UploadError(413, 'file-too-big')

      await cleanUp(BATCH).catch(err => console.error('[sedim/uploads]', err))
      const limits = await limitsOf(userId)
      const direct = (await store.putUrl?.(file.id, file.size)) ?? null
      // added before counting, so many at the same moment cannot slip past the limit together
      await db.add(file)
      const used = await db.usage(userId)
      if (used.files > limits.files || used.bytes > limits.bytes) {
        await db.delete(file.id)
        throw new UploadError(409, 'storage-full')
      }
      return { file, direct }
    },

    /** The second step, if the bytes come to this app. */
    async receive(userId: string, id: string, read: (max: number) => Promise<Uint8Array>): Promise<void> {
      const file = await ownRow(userId, id)
      if (file.state !== 'pending') throw notFound()
      const bytes = await read(file.size)
      if (bytes.byteLength !== file.size) throw new UploadError(400, 'wrong-size')
      // not the id of the request, which some databases also find in other letters
      await store.save(file.id, bytes)
    },

    /** The last step. Before it, nobody can see the file. */
    finish: async (userId: string, id: string): Promise<UploadedFile> => finish(await ownRow(userId, id)),

    /** Stores a file that your own code made, such as an export. The limits do not hold it up. */
    async add(ownerId: string, input: { kind: string; name: string; type: string; bytes: Uint8Array }): Promise<UploadedFile> {
      if (!kindOf(input.kind)) throw new UploadError(400, 'unknown-kind')
      const file = draft(ownerId, input.kind, input.name, input.type, input.bytes.byteLength)
      await db.add(file)
      await store.save(file.id, input.bytes)
      return finish(file)
    },

    /** The file, if it is finished and belongs to this person. Ask this before you store an id that came from a browser. */
    async own(userId: string, id: unknown): Promise<UploadedFile> {
      const file = typeof id === 'string' ? await ownRow(userId, id) : null
      if (file?.state !== 'ready') throw notFound()
      return file
    },

    /** The file, if this person may read it. Null stands for a visitor without a login. */
    async readable(userId: string | null, id: string): Promise<UploadedFile> {
      const file = await db.find(id)
      if (file?.state !== 'ready') throw notFound()
      if (file.ownerId !== userId && !(await kindOf(file.kind)?.canRead?.(file, userId))) throw notFound()
      return file
    },

    /** The bytes, for your own code. It does not ask who wants them. */
    async bytes(id: string): Promise<Uint8Array> {
      const file = await db.find(id)
      const bytes = file?.state === 'ready' && (await store.read(file.id))
      if (!bytes) throw notFound()
      return bytes
    },

    /** Files of one person, the newest first. Pass `next` as `before` for older ones. */
    async list(userId: string, { kind, before }: { kind?: string | undefined; before?: string | undefined } = {}): Promise<{ files: UploadedFile[]; next: string | null }> {
      const [, time, id] = /^(\d{1,15})_([\w-]{1,64})$/.exec(before ?? '') ?? []
      if (before !== undefined && !id) throw new UploadError(400, 'bad-request')
      const found = await db.list(userId, PAGE_SIZE + 1, { kind, before: id ? { createdAt: new Date(Number(time)), id } : undefined })
      const files = found.slice(0, PAGE_SIZE)
      const last = found.length > PAGE_SIZE && files.at(-1)
      return { files, next: last ? `${last.createdAt.getTime()}_${last.id}` : null }
    },

    /** Only the owner can. For your own code, pass the `ownerId` of the file. */
    async remove(userId: string, id: string): Promise<void> {
      const file = await ownRow(userId, id)
      if (file.state === 'removed') return
      await db.discard({ id })
      await purgeOrLater([file])
    },

    /** For deleted accounts: removes all their files. */
    async removeUser(ownerId: string): Promise<void> {
      await db.discard({ ownerId })
      await purgeOrLater(await db.listRemoved({ ownerId }))
    },
  }
}

export type Uploads = ReturnType<typeof createUploads>
