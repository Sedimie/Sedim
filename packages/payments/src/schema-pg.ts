// src/sedim/payments/schema.ts
// The table of payments for Drizzle on Postgres. Export it from your schema file, then run a migration.

import { boolean, index, integer, type PgDatabase, type PgQueryResultHKT, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

const time = (name: string) => timestamp(name, { withTimezone: true, precision: 3 })

export const paymentCustomers = pgTable(
  'payment_customers',
  {
    userId: text('user_id').primaryKey(),
    customerId: text('customer_id').notNull().unique(),
    version: integer('version').notNull(),
    checkedAt: time('checked_at').notNull(),
    checkoutId: text('checkout_id'),
    subscriptionId: text('subscription_id'),
    priceId: text('price_id'),
    status: text('status'),
    periodEnd: time('period_end'),
    cancelAt: time('cancel_at'),
    pastDueSince: time('past_due_since'),
    isTold: boolean('is_told').notNull(),
  },
  t => ({ byCheck: index('payment_customers_checked').on(t.checkedAt) }),
)

export type Db = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert' | 'update' | 'delete'>
