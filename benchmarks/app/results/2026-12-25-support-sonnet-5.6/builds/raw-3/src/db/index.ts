import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'

const client = createClient({ url: config.databaseUrl })
export const db = drizzle(client)

export async function initDb(): Promise<void> {
  await client.execute('PRAGMA busy_timeout = 5000')
  await client.execute('PRAGMA journal_mode = WAL')
  await client.execute('PRAGMA foreign_keys = ON')
  await client.execute('PRAGMA secure_delete = ON') // deleted message text is wiped from the file
  await client.execute('SELECT 1 FROM users LIMIT 1') // fails fast if db:push was not run
}

let tail: Promise<unknown> = Promise.resolve()

/**
 * Runs database work one piece at a time. There is one server process, so this makes
 * check-then-write safe. Use db.batch for writes that must be atomic; do not nest.
 */
export function locked<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work)
  tail = result.catch(() => {})
  return result
}
