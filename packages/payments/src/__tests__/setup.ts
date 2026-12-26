import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { generateDrizzleJson, generateMigration, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle as libsql } from 'drizzle-orm/libsql'
import { drizzle as pglite } from 'drizzle-orm/pglite'
import { vi } from 'vitest'
import type { Plans } from '../access'
import * as sqliteSchema from '../schema'
import * as pgSchema from '../schema-pg'
import { createPayments, type PaymentsConfig } from '../service'
import { connectStripe } from '../stripe'
import type { FakeStripe } from '../templates/fake-stripe'
import type { PaymentsDb } from '../types'

export type Dialect = 'sqlite' | 'postgres'

/** The same queries on the dialect's own schema, as after an install. */
export async function makeDb(dialect: Dialect): Promise<PaymentsDb> {
  vi.resetModules()
  if (dialect === 'sqlite') {
    const { createPaymentsDb } = await import('../db-drizzle')
    const client = createClient({ url: ':memory:' })
    for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...sqliteSchema }))) await client.execute(statement)
    return createPaymentsDb(libsql(client))
  }
  vi.doMock('../schema.js', () => pgSchema)
  const { createPaymentsDb } = await import('../db-drizzle')
  vi.doUnmock('../schema.js')
  const client = new PGlite()
  for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...pgSchema }))) await client.exec(statement)
  return createPaymentsDb(pglite(client) as never)
}

export const plans = {
  pro: { label: 'Pro', prices: { month: 'price_pro_month', year: 'price_pro_year' } },
  team: { label: 'Team', prices: { month: 'price_team_month' } },
} satisfies Plans

/** One server. Several can share a database and a Stripe. */
export function makePayments(db: PaymentsDb, fake: FakeStripe, options: Partial<PaymentsConfig> = {}) {
  return createPayments({ db, stripe: connectStripe('sk_test_x', fake.url), plans, graceDays: 7, webhookSecret: fake.webhookSecret, returnUrl: 'http://localhost/return', ...options })
}
export const webhook = (event: { body: string; headers: Record<string, string> }) => new Request('http://localhost/payments/webhook', { method: 'POST', ...event })
