// src/sedim/payments/schema.ts
// The table of payments for Drizzle on SQLite. Export it from your schema file, then run a migration.

import { type BaseSQLiteDatabase, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const paymentCustomers = sqliteTable(
  'payment_customers',
  {
    userId: text('user_id').primaryKey(),
    customerId: text('customer_id').notNull().unique(),
    version: integer('version').notNull(),
    checkedAt: integer('checked_at', { mode: 'timestamp_ms' }).notNull(),
    checkoutId: text('checkout_id'),
    subscriptionId: text('subscription_id'),
    priceId: text('price_id'),
    status: text('status'),
    periodEnd: integer('period_end', { mode: 'timestamp_ms' }),
    cancelAt: integer('cancel_at', { mode: 'timestamp_ms' }),
    pastDueSince: integer('past_due_since', { mode: 'timestamp_ms' }),
    tellAfter: integer('tell_after', { mode: 'timestamp_ms' }),
  },
  t => ({ byCheck: index('payment_customers_checked').on(t.checkedAt) }),
)

export type Db = Pick<BaseSQLiteDatabase<'sync' | 'async', unknown>, 'select' | 'insert' | 'update' | 'delete'>
