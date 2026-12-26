// src/sedim/payments-adapter.ts
// Connects payments to your database.

import { createPaymentsDb } from './payments/db.js'
import { mongo } from './mongo.js'

export const paymentsDb = createPaymentsDb(mongo)
