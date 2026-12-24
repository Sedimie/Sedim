import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'

const client = createClient({ url: process.env['DATABASE_URL'] ?? 'file:app.db' })

// SQLite only enforces foreign keys per connection, so turn them on here.
await client.execute('PRAGMA foreign_keys = ON')
await client.execute('PRAGMA busy_timeout = 5000')

export const db = drizzle(client)
