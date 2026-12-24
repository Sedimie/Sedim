import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const invites = sqliteTable('invites', { code: text('code').primaryKey(), usedAt: integer('used_at') })
