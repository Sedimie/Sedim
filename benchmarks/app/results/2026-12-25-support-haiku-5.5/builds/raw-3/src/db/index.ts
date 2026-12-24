import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { config } from '../config'
import * as schema from './schema'

const client = createClient({ url: config.databaseUrl })
export const db = drizzle(client, { schema })

/** True when the error (or one of its causes) is a SQLite UNIQUE constraint failure. */
export function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err
  for (let i = 0; i < 4 && e; i++) {
    if (e instanceof Error && /UNIQUE constraint/.test(e.message)) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}
