import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** The product's own data about an account. `userId` is the id of the Sedim user, as text. */
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
})
