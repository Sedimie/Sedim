// src/sedim/notifications/db.ts
// The queries of notifications, for MongoDB. They need no replica set.

import type { Db } from 'mongodb'
// #if push
import type { PushDevice } from './push.js'
// #endif
import type { Notification, NotificationsDb, Setting } from './types.js'

const plain = { projection: { _id: 0 } } as const
const isTaken = (err: unknown) => (err as { code?: unknown }).code === 11000

export function createNotificationsDb(db: Db): NotificationsDb {
  const inbox = db.collection<Notification>('notification_inbox')
  const settings = db.collection<Setting>('notification_settings')
  // #if push
  const devices = db.collection<PushDevice>('notification_devices')
  // #endif

  // Rows are unique only with the indexes, so nothing is added before they are there. If it fails, the next one tries again
  let indexes: Promise<unknown> | undefined
  const ready = () =>
    (indexes ??= Promise.all([
      inbox.createIndex({ id: 1 }, { unique: true }),
      inbox.createIndex({ userId: 1, createdAt: -1 }),
      inbox.createIndex({ createdAt: 1 }),
      settings.createIndex({ userId: 1, kind: 1, channel: 1 }, { unique: true }),
      // #if push
      devices.createIndex({ endpoint: 1 }, { unique: true }),
      devices.createIndex({ userId: 1 }),
      // #endif
    ]).catch(err => {
      indexes = undefined
      throw err
    }))

  /** Two servers can add the same one at the same moment, and then one of them has to look again. */
  async function put(save: () => Promise<unknown>): Promise<void> {
    await ready()
    await save().catch(err => {
      if (!isTaken(err)) throw err
      return save()
    })
  }

  return {
    async add(rows) {
      await ready()
      try {
        await inbox.insertMany(rows.map(row => ({ ...row })), { ordered: false })
      } catch (err) {
        if (!isTaken(err)) throw err // those are there already, and all others were added
      }
    },
    list(userId, limit, before) {
      const older = before && { $or: [{ createdAt: { $lt: before.createdAt } }, { createdAt: before.createdAt, id: { $lt: before.id } }] }
      return inbox.find({ userId, ...older }, plain).sort({ createdAt: -1, id: -1 }).limit(limit).toArray()
    },
    countUnread: userId => inbox.countDocuments({ userId, readAt: null }),
    async markRead(userId, which) {
      const those = 'ids' in which ? { id: { $in: which.ids } } : { createdAt: { $lte: which.until } }
      await inbox.updateMany({ userId, readAt: null, ...those }, { $set: { readAt: new Date() } })
    },
    async removeBefore(date) {
      await inbox.deleteMany({ createdAt: { $lt: date } })
    },
    listSettings: (userIds, kind) => settings.find({ userId: { $in: userIds }, ...(kind !== undefined && { kind }) }, plain).toArray(),
    saveSetting: ({ isOn, ...which }) => put(() => settings.updateOne(which, { $set: { isOn } }, { upsert: true })),
    async removeUser(userId) {
      await inbox.deleteMany({ userId })
      await settings.deleteMany({ userId })
      // #if push
      await devices.deleteMany({ userId })
      // #endif
    },
    // #if push

    savePushDevice: device => put(() => devices.updateOne({ endpoint: device.endpoint }, { $set: device }, { upsert: true })),
    async removePushDevice(endpoint) {
      await devices.deleteOne({ endpoint })
    },
    listPushDevices: userIds => devices.find({ userId: { $in: userIds } }, plain).toArray(),
    // #endif
  }
}
