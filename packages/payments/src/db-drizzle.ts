// src/sedim/payments/db.ts
// The queries of payments, written with Drizzle.

import { and, asc, eq, lt } from 'drizzle-orm'
import { type Db, paymentCustomers as customers } from './schema.js'
import type { PaymentsDb } from './types.js'

/** MySQL has other words for some things. */
interface Insert extends PromiseLike<unknown> {
  onConflictDoNothing?(): PromiseLike<unknown>
  onDuplicateKeyUpdate?(config: { set: object }): PromiseLike<unknown>
}
interface Update extends PromiseLike<unknown> {
  returning?(): PromiseLike<unknown[]>
}

export function createPaymentsDb(db: Db): PaymentsDb {
  return {
    async find(userId) {
      return (await db.select().from(customers).where(eq(customers.userId, userId)))[0] ?? null
    },
    async findByCustomer(customerId) {
      return (await db.select().from(customers).where(eq(customers.customerId, customerId)))[0] ?? null
    },
    async add(row) {
      const insert = db.insert(customers).values(row) as Insert
      await (insert.onConflictDoNothing?.() ?? insert.onDuplicateKeyUpdate!({ set: { userId: customers.userId } }))
    },
    async update(userId, version, change) {
      const update = db
        .update(customers)
        .set({ ...change, version: version + 1 })
        .where(and(eq(customers.userId, userId), eq(customers.version, version))) as Update
      if (update.returning) return (await update.returning()).length > 0
      const [result] = (await update) as [{ affectedRows: number }]
      return result.affectedRows > 0
    },
    async listUnchecked(checkedBefore, limit) {
      return db.select().from(customers).where(lt(customers.checkedAt, checkedBefore)).orderBy(asc(customers.checkedAt)).limit(limit)
    },
    async delete(userId) {
      await db.delete(customers).where(eq(customers.userId, userId))
    },
  }
}
