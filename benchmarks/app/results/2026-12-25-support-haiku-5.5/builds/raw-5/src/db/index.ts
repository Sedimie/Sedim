import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'

const client = createClient({ url: config.databaseUrl })
await client.execute('PRAGMA foreign_keys = ON')

export const db = drizzle(client)
