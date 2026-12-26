// src/sedim/payments-adapter.ts
// Connects payments to your database. Edit the first import if your Prisma client lives somewhere else.

import { prisma } from '../lib/prisma.js'
import { createPaymentsDb } from './payments/db.js'

export const paymentsDb = createPaymentsDb(prisma)
