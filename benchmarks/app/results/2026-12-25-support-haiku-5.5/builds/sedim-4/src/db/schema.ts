import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// Our own data about an account. Auth and chat keep their own tables.
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
  termsAcceptedAt: integer('terms_accepted_at', { mode: 'timestamp_ms' }).notNull(),
})
