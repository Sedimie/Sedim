// src/sedim/jobs/db.ts
// The queries of background jobs, for MongoDB. They need no replica set.

import type { Db } from 'mongodb'
import type { Job, JobsDb } from './types.js'

const plain = { projection: { _id: 0 } } as const

export function createJobsDb(client: object): JobsDb {
  const jobs = (client as Db).collection<Job>('background_jobs')

  // Ids are unique only with the index, so nothing is added before it is there. If it fails, the next one tries again
  let indexes: Promise<unknown> | undefined
  const ready = () =>
    (indexes ??= Promise.all([jobs.createIndex({ id: 1 }, { unique: true }), jobs.createIndex({ state: 1, runAt: 1 })]).catch(err => {
      indexes = undefined
      throw err
    }))

  return {
    async add(job) {
      await ready()
      try {
        await jobs.insertOne({ ...job })
      } catch (err) {
        if ((err as { code?: unknown }).code !== 11000) throw err // it is there already
      }
    },
    due: (names, now, limit) =>
      jobs.find({ state: { $in: ['waiting', 'running'] }, runAt: { $lte: now }, name: { $in: names } }, plain).sort({ runAt: 1 }).limit(limit).toArray(),
    async change({ id, attempts }, change, { states, dueBefore }) {
      const where = { id, attempts, state: { $in: states }, ...(dueBefore && { runAt: { $lte: dueBefore } }) }
      return (await jobs.updateOne(where, { $set: change })).matchedCount > 0
    },
    find: id => jobs.findOne({ id }, plain),
    list: (state, limit) => jobs.find({ state }, plain).sort({ runAt: -1 }).limit(limit).toArray(),
    async removeEnded(state, before) {
      await jobs.deleteMany({ state, endedAt: { $lt: before } })
    },
  }
}
