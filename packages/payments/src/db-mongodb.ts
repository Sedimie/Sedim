// src/sedim/payments/db.ts
// The queries of payments, for MongoDB. They need no replica set.

import type { Db } from 'mongodb'
import type { PaymentCustomer, PaymentsDb } from './types.js'

const plain = { projection: { _id: 0 } } as const

export function createPaymentsDb(db: Db): PaymentsDb {
  const customers = db.collection<PaymentCustomer>('payment_customers')

  // made before the first row is added. If it fails, the next one tries again
  let indexes: Promise<unknown> | undefined
  const ready = () =>
    (indexes ??= Promise.all([
      customers.createIndex({ userId: 1 }, { unique: true }),
      customers.createIndex({ customerId: 1 }, { unique: true }),
      customers.createIndex({ checkedAt: 1 }),
    ]).catch(err => {
      indexes = undefined
      throw err
    }))

  return {
    find: userId => customers.findOne({ userId }, plain),
    findByCustomer: customerId => customers.findOne({ customerId }, plain),
    async add(row) {
      await ready()
      await customers.insertOne({ ...row }).catch((err: { code?: number }) => {
        if (err.code !== 11000) throw err // there already
      })
    },
    async update(userId, version, change) {
      return (await customers.updateOne({ userId, version }, { $set: { ...change, version: version + 1 } })).matchedCount > 0
    },
    listUnchecked: (checkedBefore, limit) => customers.find({ checkedAt: { $lt: checkedBefore } }, plain).sort({ checkedAt: 1 }).limit(limit).toArray(),
    async delete(userId, version) {
      return (await customers.deleteOne({ userId, version })).deletedCount > 0
    },
  }
}
