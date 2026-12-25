// src/sedim/jobs/schema.ts
// The table of background jobs for Drizzle on MySQL. Export it from your schema file, then run a migration.

import { datetime, index, int, mediumtext, mysqlTable, text, varbinary, varchar } from 'drizzle-orm/mysql-core'
import type { MySql2Database } from 'drizzle-orm/mysql2'

const time = (name: string) => datetime(name, { fsp: 3 })

export const backgroundJobs = mysqlTable(
  'background_jobs',
  {
    id: varchar('id', { length: 255 }).primaryKey(),
    // "Send" and "send" can be two jobs, and other text ignores case on MySQL
    name: varbinary('name', { length: 255 }).notNull(),
    input: mediumtext('input').notNull(),
    state: varchar('state', { length: 20, enum: ['waiting', 'running', 'done', 'failed'] }).notNull(),
    runAt: time('run_at').notNull(),
    attempts: int('attempts').notNull(),
    maxAttempts: int('max_attempts').notNull(),
    error: text('error'),
    createdAt: time('created_at').notNull(),
    endedAt: time('ended_at'),
  },
  t => ({ due: index('background_jobs_due').on(t.state, t.runAt) }),
)

export type Db = Pick<MySql2Database, 'select' | 'insert' | 'update' | 'delete'>
