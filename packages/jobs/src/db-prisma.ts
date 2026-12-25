// src/sedim/jobs/db.ts
// The queries of background jobs, written with Prisma.

import type { Job, JobsDb } from './types.js'

interface Model {
  upsert(args: { where: object; create: object; update: object }): Promise<unknown>
  findUnique(args: { where: object }): Promise<unknown>
  findMany(args: { where: object; orderBy: object; take: number }): Promise<unknown>
  updateMany(args: { where: object; data: object }): Promise<{ count: number }>
  deleteMany(args: { where: object }): Promise<unknown>
}

/** Takes your Prisma client, or a transaction of it. */
export function createJobsDb(client: object): JobsDb {
  // your client is typed by your own schema, so its model is narrowed here once
  const { backgroundJob: jobs } = client as { backgroundJob: Model }

  return {
    async add(job) {
      try {
        // not `create`: on Postgres its error would end the transaction it is in
        await jobs.upsert({ where: { id: job.id }, create: job, update: {} })
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err // it was added at the same moment
      }
    },
    due: (names, now, limit) =>
      jobs.findMany({ where: { state: { in: ['waiting', 'running'] }, runAt: { lte: now }, name: { in: names } }, orderBy: { runAt: 'asc' }, take: limit }) as Promise<Job[]>,
    async change({ id, attempts }, change, { states, dueBefore }) {
      const where = { id, attempts, state: { in: states }, ...(dueBefore && { runAt: { lte: dueBefore } }) }
      return (await jobs.updateMany({ where, data: change })).count > 0
    },
    find: id => jobs.findUnique({ where: { id } }) as Promise<Job | null>,
    list: (state, limit) => jobs.findMany({ where: { state }, orderBy: { runAt: 'desc' }, take: limit }) as Promise<Job[]>,
    async removeEnded(state, before) {
      await jobs.deleteMany({ where: { state, endedAt: { lt: before } } })
    },
  }
}
