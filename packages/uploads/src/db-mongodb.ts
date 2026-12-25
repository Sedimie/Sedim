// src/sedim/uploads/db.ts
// The queries of uploads, for MongoDB. They need no replica set.

import type { Db } from 'mongodb'
import type { UploadedFile, UploadsDb } from './types.js'

const plain = { projection: { _id: 0 } } as const

export function createUploadsDb(db: Db): UploadsDb {
  const files = db.collection<UploadedFile>('upload_files')

  // made before the first file is added. If it fails, the next one tries again
  let indexes: Promise<unknown> | undefined
  const ready = () =>
    (indexes ??= Promise.all([
      files.createIndex({ id: 1 }, { unique: true }),
      files.createIndex({ ownerId: 1, createdAt: -1 }),
      files.createIndex({ state: 1, createdAt: 1 }),
    ]).catch(err => {
      indexes = undefined
      throw err
    }))

  return {
    async add(file) {
      await ready()
      await files.insertOne({ ...file })
    },
    find: id => files.findOne({ id }, plain),
    list(ownerId, limit, { kind, before }) {
      const older = before && { $or: [{ createdAt: { $lt: before.createdAt } }, { createdAt: before.createdAt, id: { $lt: before.id } }] }
      return files.find({ ownerId, state: 'ready', ...(kind !== undefined && { kind }), ...older }, plain).sort({ createdAt: -1, id: -1 }).limit(limit).toArray()
    },
    async usage(ownerId) {
      const kept = { $cond: [{ $eq: ['$state', 'removed'] }, 0, '$size'] }
      const [row] = await files.aggregate<{ files: number; bytes: number }>([{ $match: { ownerId } }, { $group: { _id: null, files: { $sum: 1 }, bytes: { $sum: kept } } }]).toArray()
      return { files: row?.files ?? 0, bytes: row?.bytes ?? 0 }
    },
    async finish(id) {
      await files.updateOne({ id, state: 'pending' }, { $set: { state: 'ready' } })
    },
    async discard(which) {
      const those = 'unfinishedBefore' in which ? { state: 'pending' as const, createdAt: { $lt: which.unfinishedBefore } } : { ...which, state: { $ne: 'removed' as const } }
      await files.updateMany(those, { $set: { state: 'removed', name: '' } })
    },
    listRemoved(which) {
      if ('ownerId' in which) return files.find({ ownerId: which.ownerId, state: 'removed' }, plain).toArray()
      return files.find({ state: 'removed', createdAt: { $lt: which.createdBefore } }, plain).limit(which.limit).toArray()
    },
    async delete(id) {
      await files.deleteOne({ id })
    },
  }
}
