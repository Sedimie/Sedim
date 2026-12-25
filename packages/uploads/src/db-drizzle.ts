// src/sedim/uploads/db.ts
// The queries of uploads, written with Drizzle.

import { and, count, desc, eq, lt, ne, or, sql } from 'drizzle-orm'
import { type Db, uploadFiles as files } from './schema.js'
import type { UploadsDb } from './types.js'

export function createUploadsDb(db: Db): UploadsDb {
  return {
    async add(file) {
      await db.insert(files).values(file)
    },
    async find(id) {
      const [file] = await db.select().from(files).where(eq(files.id, id)).limit(1)
      return file ?? null
    },
    async list(ownerId, limit, { kind, before }) {
      const older = before && or(lt(files.createdAt, before.createdAt), and(eq(files.createdAt, before.createdAt), lt(files.id, before.id)))
      return db
        .select()
        .from(files)
        .where(and(eq(files.ownerId, ownerId), eq(files.state, 'ready'), kind === undefined ? undefined : eq(files.kind, kind), older))
        .orderBy(desc(files.createdAt), desc(files.id))
        .limit(limit)
    },
    async usage(ownerId) {
      const bytes = sql<unknown>`sum(case when ${files.state} = 'removed' then 0 else ${files.size} end)`
      const [row] = await db.select({ files: count(), bytes }).from(files).where(eq(files.ownerId, ownerId))
      return { files: row?.files ?? 0, bytes: Number(row?.bytes ?? 0) }
    },
    async finish(id) {
      await db.update(files).set({ state: 'ready' }).where(and(eq(files.id, id), eq(files.state, 'pending')))
    },
    async discard(which) {
      const those =
        'id' in which ? eq(files.id, which.id)
        : 'ownerId' in which ? and(eq(files.ownerId, which.ownerId), ne(files.state, 'removed'))
        : and(eq(files.state, 'pending'), lt(files.createdAt, which.unfinishedBefore))
      await db.update(files).set({ state: 'removed', name: '' }).where(those)
    },
    async listRemoved(which) {
      if ('ownerId' in which) return db.select().from(files).where(and(eq(files.ownerId, which.ownerId), eq(files.state, 'removed')))
      return db.select().from(files).where(and(eq(files.state, 'removed'), lt(files.createdAt, which.createdBefore))).limit(which.limit)
    },
    async delete(id) {
      await db.delete(files).where(eq(files.id, id))
    },
  }
}
