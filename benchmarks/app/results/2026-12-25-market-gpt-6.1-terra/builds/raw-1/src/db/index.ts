import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
export const client = createClient({ url: process.env.DATABASE_URL ?? 'file:app.db' })
export const db = drizzle(client)
