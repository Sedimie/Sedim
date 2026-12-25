import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { generateDrizzleJson, generateMigration, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle as libsql } from 'drizzle-orm/libsql'
import { drizzle as pglite } from 'drizzle-orm/pglite'
import { vi } from 'vitest'
import * as sqliteSchema from '../schema'
import * as pgSchema from '../schema-pg'
import { createUploads, type UploadsConfig } from '../service'
import type { UploadsDb } from '../types'

export type Dialect = 'sqlite' | 'postgres'

/** The same queries on the dialect's own schema, as after an install. */
export async function makeDb(dialect: Dialect): Promise<UploadsDb> {
  vi.resetModules()
  if (dialect === 'sqlite') {
    const { createUploadsDb } = await import('../db-drizzle')
    const client = createClient({ url: ':memory:' })
    for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...sqliteSchema }))) await client.execute(statement)
    return createUploadsDb(libsql(client))
  }
  vi.doMock('../schema.js', () => pgSchema)
  const { createUploadsDb } = await import('../db-drizzle')
  vi.doUnmock('../schema.js')
  const client = new PGlite()
  for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...pgSchema }))) await client.exec(statement)
  return createUploadsDb(pglite(client) as never)
}

export function makeUploads(db: UploadsDb, options: Partial<UploadsConfig> = {}) {
  const bytes = new Map<string, Uint8Array>()
  const store = {
    isDown: false,
    async save(id: string, content: Uint8Array) {
      bytes.set(id, content)
    },
    read: async (id: string) => bytes.get(id) ?? null,
    async remove(id: string) {
      if (store.isDown) throw new Error('away')
      bytes.delete(id)
    },
  }
  const uploads = createUploads({ db, store, kinds: { note: {} }, limitsOf: () => ({ files: 100, bytes: 1e6 }), ...options })
  const add = (owner: string, text = 'text', name = 'a.txt') => uploads.add(owner, { kind: 'note', name, type: 'text/plain', bytes: Buffer.from(text) })
  return { uploads, store, bytes, add }
}
