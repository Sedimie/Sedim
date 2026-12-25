// src/sedim/notifications/db.ts
// The queries of notifications, written with Prisma.

// #if push
import type { PushDevice } from './push.js'
// #endif
import type { Notification, NotificationsDb, Setting } from './types.js'

interface Model {
  createMany(args: { data: object[] }): Promise<unknown>
  upsert(args: { where: object; create: object; update: object }): Promise<unknown>
  findMany(args: { where: object; orderBy?: object; take?: number }): Promise<unknown>
  count(args: { where: object }): Promise<number>
  updateMany(args: { where: object; data: object }): Promise<unknown>
  deleteMany(args: { where: object }): Promise<unknown>
}
const isTaken = (err: unknown) => (err as { code?: string }).code === 'P2002'

/** Two servers can add the same row at the same moment, and then one of them has to look again. */
async function put(model: Model, args: Parameters<Model['upsert']>[0]): Promise<void> {
  try {
    await model.upsert(args)
  } catch (err) {
    if (!isTaken(err)) throw err
    await model.upsert(args)
  }
}

export function createNotificationsDb(client: object): NotificationsDb {
  // your client is typed by your own schema, so its models are narrowed here once
  const { inboxNotification: inbox, notificationSetting: settings } = client as Record<'inboxNotification' | 'notificationSetting', Model>
  // #if push
  const { notificationDevice: devices } = client as { notificationDevice: Model }
  // #endif

  return {
    async add(rows) {
      try {
        await inbox.createMany({ data: rows })
      } catch (err) {
        if (!isTaken(err)) throw err
        // some are there already, and then none of them was added
        for (const row of rows) await put(inbox, { where: { id: row.id }, create: row, update: {} })
      }
    },
    async list(userId, limit, before) {
      const older = before && { OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }] }
      return (await inbox.findMany({ where: { userId, ...older }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit })) as Notification[]
    },
    countUnread: userId => inbox.count({ where: { userId, readAt: null } }),
    async markRead(userId, which) {
      const those = 'ids' in which ? { id: { in: which.ids } } : { createdAt: { lte: which.until } }
      await inbox.updateMany({ where: { userId, readAt: null, ...those }, data: { readAt: new Date() } })
    },
    async removeBefore(date) {
      await inbox.deleteMany({ where: { createdAt: { lt: date } } })
    },
    listSettings: async (userIds, kind) => (await settings.findMany({ where: { userId: { in: userIds }, ...(kind !== undefined && { kind }) } })) as Setting[],
    async saveSetting({ isOn, ...which }) {
      await put(settings, { where: { userId_kind_channel: which }, create: { ...which, isOn }, update: { isOn } })
    },
    async removeUser(userId) {
      await inbox.deleteMany({ where: { userId } })
      await settings.deleteMany({ where: { userId } })
      // #if push
      await devices.deleteMany({ where: { userId } })
      // #endif
    },
    // #if push

    savePushDevice: device => put(devices, { where: { endpoint: device.endpoint }, create: device, update: device }),
    async removePushDevice(endpoint) {
      await devices.deleteMany({ where: { endpoint } })
    },
    listPushDevices: async userIds => (await devices.findMany({ where: { userId: { in: userIds } } })) as PushDevice[],
    // #endif
  }
}
