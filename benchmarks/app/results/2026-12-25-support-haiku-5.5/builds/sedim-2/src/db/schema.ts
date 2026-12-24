import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** The product's own data about each account. Sedim's auth tables do not hold the name. */
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
})
