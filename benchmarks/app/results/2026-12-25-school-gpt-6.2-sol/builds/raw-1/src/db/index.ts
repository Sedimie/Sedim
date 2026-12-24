import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'

const client = createClient({ url: process.env.DATABASE_URL ?? 'file:app.db' })
export const db = drizzle(client)

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
let pendingWrite: Promise<unknown> = Promise.resolve()

// Serialize writes across the local SQLite connections in this server process.
export function writeDb<T>(work: () => Promise<T>): Promise<T> {
  const result = pendingWrite.then(work)
  pendingWrite = result.catch(() => undefined)
  return result
}

export function writeTransaction<T>(
  work: (tx: Transaction) => Promise<T>,
  afterCommit?: (result: T) => Promise<void>,
): Promise<T> {
  return writeDb(async () => {
    const result = await db.transaction(work)
    await afterCommit?.(result)
    return result
  })
}
