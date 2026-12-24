import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

// The display name of each account, written at signup. Sedim's auth tables stay untouched.
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
})
