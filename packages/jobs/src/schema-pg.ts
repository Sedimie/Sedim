// src/sedim/jobs/schema.ts
// The table of background jobs for Drizzle on Postgres. Export it from your schema file, then run a migration.

import { index, integer, pgTable, text, timestamp, type PgDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core'

const time = (name: string) => timestamp(name, { withTimezone: true, precision: 3 })

export const backgroundJobs = pgTable(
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

export type Db = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert' | 'update' | 'delete'>
