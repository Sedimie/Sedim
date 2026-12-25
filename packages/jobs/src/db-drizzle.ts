// src/sedim/jobs/db.ts
// The queries of background jobs, written with Drizzle.

import { and, asc, desc, eq, inArray, lt, lte } from 'drizzle-orm'
import { backgroundJobs as jobs, type Db } from './schema.js'
import type { JobsDb } from './types.js'

// MySQL does not know `onConflict`, and it counts the changed rows instead of returning them
interface Insert {
  onConflictDoNothing?(): PromiseLike<unknown>
  onDuplicateKeyUpdate?(change: { set: object }): PromiseLike<unknown>
}
interface Update extends PromiseLike<unknown> {
  returning?(): PromiseLike<unknown[]>
}

async function countChanged(update: Update): Promise<number> {
  if (update.returning) return (await update.returning()).length
  const [result] = (await update) as [{ affectedRows: number }]
  return result.affectedRows
}

export function createJobsDb(client: object): JobsDb {
  // your `db`, or a transaction of it
  const db = client as Db

  return {
    async add(job) {
      const insert = db.insert(jobs).values(job) as unknown as Insert
      await (insert.onConflictDoNothing?.() ?? insert.onDuplicateKeyUpdate!({ set: { id: jobs.id } }))
    },
    due: (names, now, limit) =>
      db
        .select()
        .from(jobs)
        .where(and(inArray(jobs.state, ['waiting', 'running']), lte(jobs.runAt, now), inArray(jobs.name, names)))
        .orderBy(asc(jobs.runAt))
        .limit(limit),
    change: async ({ id, attempts }, change, { states, dueBefore }) =>
      (await countChanged(
        db
          .update(jobs)
          .set(change)
          .where(and(eq(jobs.id, id), eq(jobs.attempts, attempts), inArray(jobs.state, states), dueBefore && lte(jobs.runAt, dueBefore))) as unknown as Update,
      )) > 0,
    find: async id => (await db.select().from(jobs).where(eq(jobs.id, id)))[0] ?? null,
    list: (state, limit) => db.select().from(jobs).where(eq(jobs.state, state)).orderBy(desc(jobs.runAt)).limit(limit),
    async removeEnded(state, before) {
      await db.delete(jobs).where(and(eq(jobs.state, state), lt(jobs.endedAt, before)))
    },
  }
}
