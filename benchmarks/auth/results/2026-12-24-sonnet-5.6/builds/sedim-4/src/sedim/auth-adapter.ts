// Wires the app's Drizzle instance to the auth module.
import { db } from '../db/index'
import { createDrizzleAdapter } from './auth/adapters/drizzle'

export const dbAdapter = createDrizzleAdapter(db)
