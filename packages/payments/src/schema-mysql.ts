// src/sedim/payments/schema.ts
// The table of payments for Drizzle on MySQL. Export it from your schema file, then run a migration.

import { boolean, datetime, index, int, mysqlTable, varbinary, varchar } from 'drizzle-orm/mysql-core'
import type { MySql2Database } from 'drizzle-orm/mysql2'

// Text ignores case on MySQL, and "cus_A" and "cus_a" are two customers, so these are varbinary
const exact = (name: string) => varbinary(name, { length: 255 })
const time = (name: string) => datetime(name, { fsp: 3 })

export const paymentCustomers = mysqlTable(
  'payment_customers',
  {
    userId: exact('user_id').primaryKey(),
    customerId: exact('customer_id').notNull().unique(),
    version: int('version').notNull(),
    checkedAt: time('checked_at').notNull(),
    checkoutId: exact('checkout_id'),
    subscriptionId: exact('subscription_id'),
    priceId: exact('price_id'),
    status: varchar('status', { length: 50 }),
    periodEnd: time('period_end'),
    cancelAt: time('cancel_at'),
    pastDueSince: time('past_due_since'),
    isTold: boolean('is_told').notNull(),
  },
  t => ({ byCheck: index('payment_customers_checked').on(t.checkedAt) }),
)

export type Db = Pick<MySql2Database, 'select' | 'insert' | 'update' | 'delete'>
