import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'

const client = createClient({ url: config.databaseUrl })
// Wait, rather than fail, if another process holds the write lock.
await client.execute('PRAGMA busy_timeout = 5000')
export const db = drizzle(client)
