// src/sedim/jobs/schema.ts
// The table of background jobs for Drizzle on SQLite. Export it from your schema file, then run a migration.

import { index, integer, sqliteTable, text, type BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'

const time = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const backgroundJobs = sqliteTable(
  'background_jobs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    input: text('input').notNull(),
    state: text('state', { enum: ['waiting', 'running', 'done', 'failed'] }).notNull(),
    runAt: time('run_at').notNull(),
    attempts: integer('attempts').notNull(),
    maxAttempts: integer('max_attempts').notNull(),
    error: text('error'),
    createdAt: time('created_at').notNull(),
    endedAt: time('ended_at'),
  },
  t => ({ due: index('background_jobs_due').on(t.state, t.runAt) }),
)

export type Db = Pick<
  BaseSQLiteDatabase<'sync' | 'async', unknown>,
  | 'select' | 'insert' | 'update' | 'delete'
  // #if mysql
  | 'transaction' // never stamped: the queries are type checked with this file, those for MySQL too
  // #endif
>
