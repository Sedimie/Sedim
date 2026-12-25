// src/sedim/notifications/schema.ts
// The tables of notifications for Drizzle on MySQL. Export them from your schema file, then run a migration.

import { boolean, datetime, index, mysqlTable, primaryKey, text, varbinary, varchar } from 'drizzle-orm/mysql-core'
import type { MySql2Database } from 'drizzle-orm/mysql2'

// Text ignores case on MySQL, and "Ann" and "ann" can be two people, so these are varbinary
const exact = (name: string) => varbinary(name, { length: 255 })
const time = (name: string) => datetime(name, { fsp: 3 })

export const notificationInbox = mysqlTable(
  'notification_inbox',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    userId: exact('user_id').notNull(),
    kind: exact('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url'),
    createdAt: time('created_at').notNull(),
    readAt: time('read_at'),
  },
  t => ({ byUser: index('notification_inbox_user').on(t.userId, t.createdAt), byAge: index('notification_inbox_age').on(t.createdAt) }),
)

export const notificationSettings = mysqlTable(
  'notification_settings',
  {
    userId: exact('user_id').notNull(),
    kind: exact('kind').notNull(),
    channel: varchar('channel', { length: 20, enum: ['inbox', 'email', 'push'] }).notNull(),
    isOn: boolean('is_on').notNull(),
  },
  // the name drizzle-kit reads back. With another one, every push would make the key anew, and fail
  t => ({ pk: primaryKey({ name: 'notification_settings_user_id_kind_channel', columns: [t.userId, t.kind, t.channel] }) }),
)

// #if push
export const notificationDevices = mysqlTable(
  'notification_devices',
  {
    endpoint: varbinary('endpoint', { length: 2048 }).primaryKey(),
    userId: exact('user_id').notNull(),
    sessionId: varchar('session_id', { length: 255 }).notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
  },
  t => ({ byUser: index('notification_devices_user').on(t.userId) }),
)

// #endif
export type Db = Pick<MySql2Database, 'select' | 'insert' | 'update' | 'delete'>
