import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey().notNull(),
  displayName: text('display_name').notNull(),
  country: text('country', { enum: ['DE', 'AT', 'CH'] }).notNull(),
})

export const listings = sqliteTable('listings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  priceCents: integer('price_cents').notNull(),
  sellerId: text('seller_id').notNull(),
  sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
}, (table) => [
  index('listings_sold_id').on(table.sold, table.id),
  index('listings_seller_sold').on(table.sellerId, table.sold),
])
