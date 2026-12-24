import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const profiles = sqliteTable('profiles', { userId: text('user_id').primaryKey(), displayName: text('display_name').notNull(), country: text('country').notNull() })
export const listings = sqliteTable('listings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  priceCents: integer('price_cents').notNull(),
  sellerId: text('seller_id').notNull(),
  sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
})
