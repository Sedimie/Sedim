// src/sedim/payments/db.ts
// The queries of payments, written with Prisma.

import type { PaymentCustomer, PaymentsDb } from './types.js'

interface Model {
  create(args: { data: object }): Promise<unknown>
  findUnique(args: { where: { userId: string } | { customerId: string } }): Promise<unknown>
  findMany(args: { where: object; orderBy: object; take: number }): Promise<unknown>
  updateMany(args: { where: object; data: object }): Promise<{ count: number }>
  deleteMany(args: { where: object }): Promise<{ count: number }>
}

export function createPaymentsDb(client: object): PaymentsDb {
  // your client is typed by your own schema, so its model is narrowed here once
  const { paymentCustomer: customers } = client as { paymentCustomer: Model }

  return {
    async find(userId) {
      const row = (await customers.findUnique({ where: { userId } })) as PaymentCustomer | null
      // MySQL also finds "ann" for "Ann", and that can be somebody else
      return row?.userId === userId ? row : null
    },
    findByCustomer: async customerId => (await customers.findUnique({ where: { customerId } })) as PaymentCustomer | null,
    async add(row) {
      await customers.create({ data: row }).catch((err: { code?: string }) => {
        if (err.code !== 'P2002') throw err // there already
      })
    },
    async update(userId, version, change) {
      return (await customers.updateMany({ where: { userId, version }, data: { ...change, version: version + 1 } })).count > 0
    },
    async listUnchecked(checkedBefore, limit) {
      return (await customers.findMany({ where: { checkedAt: { lt: checkedBefore } }, orderBy: { checkedAt: 'asc' }, take: limit })) as PaymentCustomer[]
    },
    async delete(userId, version) {
      return (await customers.deleteMany({ where: { userId, version } })).count > 0
    },
  }
}
