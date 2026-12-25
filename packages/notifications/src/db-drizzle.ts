// src/sedim/notifications/db.ts
// The queries of notifications, written with Drizzle.

import { and, count, desc, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm'
import { type Db, notificationInbox as inbox, notificationSettings as settings } from './schema.js'
// #if push
import { notificationDevices as devices } from './schema.js'
// #endif
import type { NotificationsDb } from './types.js'

// MySQL has another word for it
interface Insert {
  onConflictDoNothing?(): PromiseLike<unknown>
  onDuplicateKeyUpdate?(change: { set: object }): PromiseLike<unknown>
}
/** Leaves rows that are there already as they are. */
async function ifNew(insert: unknown, same: object): Promise<void> {
  const { onConflictDoNothing, onDuplicateKeyUpdate } = insert as Insert
  await (onConflictDoNothing?.call(insert) ?? onDuplicateKeyUpdate!.call(insert, { set: same }))
}

export function createNotificationsDb(db: Db): NotificationsDb {
  return {
    add: rows => ifNew(db.insert(inbox).values(rows), { id: inbox.id }),
    async list(userId, limit, before) {
      const older = before && or(lt(inbox.createdAt, before.createdAt), and(eq(inbox.createdAt, before.createdAt), lt(inbox.id, before.id)))
      return db.select().from(inbox).where(and(eq(inbox.userId, userId), older)).orderBy(desc(inbox.createdAt), desc(inbox.id)).limit(limit)
    },
    async countUnread(userId) {
      const [row] = await db.select({ unread: count() }).from(inbox).where(and(eq(inbox.userId, userId), isNull(inbox.readAt)))
      return row?.unread ?? 0
    },
    async markRead(userId, which) {
      const those = 'ids' in which ? inArray(inbox.id, which.ids) : lte(inbox.createdAt, which.until)
      await db.update(inbox).set({ readAt: new Date() }).where(and(eq(inbox.userId, userId), isNull(inbox.readAt), those))
    },
    async removeBefore(date) {
      await db.delete(inbox).where(lt(inbox.createdAt, date))
    },
    listSettings: async (userIds, kind) =>
      db.select().from(settings).where(and(inArray(settings.userId, userIds), kind === undefined ? undefined : eq(settings.kind, kind))),
    async saveSetting({ isOn, ...which }) {
      await ifNew(db.insert(settings).values({ ...which, isOn }), { kind: settings.kind })
      const { userId, kind, channel } = which
      await db.update(settings).set({ isOn }).where(and(eq(settings.userId, userId), eq(settings.kind, kind), eq(settings.channel, channel)))
    },
    async removeUser(userId) {
      await db.delete(inbox).where(eq(inbox.userId, userId))
      await db.delete(settings).where(eq(settings.userId, userId))
      // #if push
      await db.delete(devices).where(eq(devices.userId, userId))
      // #endif
    },
    // #if push

    async savePushDevice(device) {
      await ifNew(db.insert(devices).values(device), { endpoint: devices.endpoint })
      await db.update(devices).set(device).where(eq(devices.endpoint, device.endpoint))
    },
    async removePushDevice(endpoint) {
      await db.delete(devices).where(eq(devices.endpoint, endpoint))
    },
    listPushDevices: async userIds => db.select().from(devices).where(inArray(devices.userId, userIds)),
    // #endif
  }
}
