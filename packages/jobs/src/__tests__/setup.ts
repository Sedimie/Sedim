import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@libsql/client'
import { generateDrizzleJson, generateMigration, generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle as libsql } from 'drizzle-orm/libsql'
import { drizzle as pglite } from 'drizzle-orm/pglite'
import { vi } from 'vitest'
import * as sqliteSchema from '../schema'
import * as pgSchema from '../schema-pg'
import type { JobsDb } from '../types'

export type Dialect = 'sqlite' | 'postgres'

/** The same queries on the dialect's own schema, as after an install. */
export async function makeDb(dialect: Dialect): Promise<{ client: object; connect: (client: object) => JobsDb }> {
  vi.resetModules()
  if (dialect === 'sqlite') {
    const { createJobsDb } = await import('../db-drizzle')
    const client = createClient({ url: ':memory:' })
    for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...sqliteSchema }))) await client.execute(statement)
    return { client: libsql(client), connect: createJobsDb }
  }
  vi.doMock('../schema.js', () => pgSchema)
  const { createJobsDb } = await import('../db-drizzle')
  vi.doUnmock('../schema.js')
  const client = new PGlite()
  for (const statement of await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ ...pgSchema }))) await client.exec(statement)
  return { client: pglite(client), connect: createJobsDb }
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
