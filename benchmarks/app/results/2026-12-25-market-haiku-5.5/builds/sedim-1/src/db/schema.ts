import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { users } from '../sedim/auth/schema'

// One row per account: the public profile of a Kram user.
export const profiles = sqliteTable('profiles', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  displayName: text('display_name').notNull(),
  country: text('country', { enum: ['DE', 'AT', 'CH'] }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

// Listings are never deleted: a sold one stays here with sold = true.
// Chat uses this table to decide who may talk to whom.
export const listings = sqliteTable('listings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  priceCents: integer('price_cents').notNull(),
  sellerId: text('seller_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})
