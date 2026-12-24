import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'

const client = createClient({ url: config.databaseUrl })

// WAL lets backups and other readers work while the server writes.
await client.execute('PRAGMA journal_mode = WAL')
await client.execute('PRAGMA busy_timeout = 5000')

// Use db.batch() for atomic writes. db.transaction() opens a second connection
// with this driver, and other requests then fail with SQLITE_BUSY.
export const db = drizzle(client)
