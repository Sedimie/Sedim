// src/sedim/notifications/schema.ts
// The tables of notifications for Drizzle on Postgres. Export them from your schema file, then run a migration.

import { boolean, index, type PgDatabase, type PgQueryResultHKT, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

const time = (name: string) => timestamp(name, { withTimezone: true, precision: 3 })

export const notificationInbox = pgTable(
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

export const notificationSettings = pgTable(
  'notification_settings',
  {
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    channel: text('channel', { enum: ['inbox', 'email', 'push'] }).notNull(),
    isOn: boolean('is_on').notNull(),
  },
  t => ({ pk: primaryKey({ columns: [t.userId, t.kind, t.channel] }) }),
)

// #if push
export const notificationDevices = pgTable(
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
export type Db = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert' | 'update' | 'delete'>
