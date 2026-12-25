// src/sedim/uploads/schema.ts
// The table of uploads for Drizzle on SQLite. Export it from your schema file, then run a migration.

import { type BaseSQLiteDatabase, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const uploadFiles = sqliteTable(
  'upload_files',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    size: integer('size').notNull(),
    state: text('state', { enum: ['pending', 'ready', 'removed'] }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  t => ({ byOwner: index('upload_files_owner').on(t.ownerId, t.createdAt), byState: index('upload_files_state').on(t.state, t.createdAt) }),
)

export type Db = Pick<BaseSQLiteDatabase<'sync' | 'async', unknown>, 'select' | 'insert' | 'update' | 'delete'>
