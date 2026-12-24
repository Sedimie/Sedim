import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  displayName: text('display_name').notNull(),
  country: text('country', { enum: ['DE', 'AT', 'CH'] }).notNull(),
})

export const listings = sqliteTable(
  'listings',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    priceCents: integer('price_cents').notNull(),
    sellerId: text('seller_id').notNull(),
    sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  table => [index('listings_seller').on(table.sellerId)],
)
