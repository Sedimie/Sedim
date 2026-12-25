// src/sedim/uploads/schema.ts
// The table of uploads for Drizzle on Postgres. Export it from your schema file, then run a migration.

import { bigint, index, type PgDatabase, type PgQueryResultHKT, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

export const uploadFiles = pgTable(
  'upload_files',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    state: text('state', { enum: ['pending', 'ready', 'removed'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull(),
  },
  t => ({ byOwner: index('upload_files_owner').on(t.ownerId, t.createdAt), byState: index('upload_files_state').on(t.state, t.createdAt) }),
)

export type Db = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert' | 'update' | 'delete'>
