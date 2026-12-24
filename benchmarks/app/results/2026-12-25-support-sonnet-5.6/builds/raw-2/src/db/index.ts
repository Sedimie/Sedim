import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'

const client = createClient({ url: config.databaseUrl })
export const db = drizzle(client)

let queue: Promise<unknown> = Promise.resolve()

/**
 * Runs `work` alone, so that what it reads is still true when it writes.
 * This is enough because there is one server process. For writes that must
 * succeed or fail together, use db.batch (not db.transaction).
 */
export function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

export async function initDb(): Promise<void> {
  await client.execute('PRAGMA journal_mode = WAL')
  await client.execute('PRAGMA busy_timeout = 5000')
  // Fails at startup, not on the first request, if `npm run db:push` was not run.
  await client.execute('SELECT 1 FROM users LIMIT 1')
}
