import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { env } from '../env'

const client = createClient({ url: env.databaseUrl })
if (env.databaseUrl.startsWith('file:')) await client.execute('PRAGMA journal_mode = WAL')
export const db = drizzle(client)

let tail: Promise<unknown> = Promise.resolve()

/**
 * Runs writes one at a time. There is one server process, so this is enough to
 * make "check, then write" safe. Do not nest calls.
 */
export function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work)
  tail = result.catch(() => {})
  return result
}
