import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

// One row per account: the display name the chat shows. Written once, at signup.
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
})
