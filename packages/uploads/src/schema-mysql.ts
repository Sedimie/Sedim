// src/sedim/uploads/schema.ts
// The table of uploads for Drizzle on MySQL. Export it from your schema file, then run a migration.

import { bigint, datetime, index, mysqlTable, varbinary, varchar } from 'drizzle-orm/mysql-core'
import type { MySql2Database } from 'drizzle-orm/mysql2'

// Text ignores case on MySQL, and "Ann" and "ann" can be two people, so these are varbinary
const exact = (name: string) => varbinary(name, { length: 255 })

export const uploadFiles = mysqlTable(
  'upload_files',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    ownerId: exact('owner_id').notNull(),
    kind: exact('kind').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    type: varchar('type', { length: 255 }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    state: varchar('state', { length: 20, enum: ['pending', 'ready', 'removed'] }).notNull(),
    createdAt: datetime('created_at', { fsp: 3 }).notNull(),
  },
  t => ({ byOwner: index('upload_files_owner').on(t.ownerId, t.createdAt), byState: index('upload_files_state').on(t.state, t.createdAt) }),
)

export type Db = Pick<MySql2Database, 'select' | 'insert' | 'update' | 'delete'>
