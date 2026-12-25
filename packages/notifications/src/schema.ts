// src/sedim/notifications/schema.ts
// The tables of notifications for Drizzle on SQLite. Export them from your schema file, then run a migration.

import { type BaseSQLiteDatabase, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

const time = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const notificationInbox = sqliteTable(
  'notification_inbox',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    url: text('url'),
    createdAt: time('created_at').notNull(),
    readAt: time('read_at'),
  },
  t => ({ byUser: index('notification_inbox_user').on(t.userId, t.createdAt), byAge: index('notification_inbox_age').on(t.createdAt) }),
)

export const notificationSettings = sqliteTable(
  'notification_settings',
  {
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    channel: text('channel', { enum: ['inbox', 'email', 'push'] }).notNull(),
    isOn: integer('is_on', { mode: 'boolean' }).notNull(),
  },
  t => ({ pk: primaryKey({ columns: [t.userId, t.kind, t.channel] }) }),
)

// #if push
export const notificationDevices = sqliteTable(
  'notification_devices',
  {
    endpoint: text('endpoint').primaryKey(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
  },
  t => ({ byUser: index('notification_devices_user').on(t.userId) }),
)

// #endif
export type Db = Pick<BaseSQLiteDatabase<'sync' | 'async', unknown>, 'select' | 'insert' | 'update' | 'delete'>
