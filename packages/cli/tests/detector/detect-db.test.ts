import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { detectDB } from '../../src/detector/detect-db'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fix = (name: string) => path.resolve(__dirname, '../../../../apps/playground', name)

describe('detectDB', () => {
  it('detects postgres from @neondatabase/serverless dep', async () => {
    const result = await detectDB(fix('nextjs-drizzle-ts'))
    expect(result.value).toBe('postgres')
    expect(result.confidence).toBe('high')
    expect(result.evidence.some(e => e.includes('neondatabase'))).toBe(true)
  })

  it('detects postgres from drizzle.config.ts dialect field', async () => {
    // nextjs-existing-auth also has neondatabase dep
    const result = await detectDB(fix('nextjs-existing-auth'))
    expect(result.value).toBe('postgres')
    expect(result.confidence).toBe('high')
  })

  it('returns unknown when no db signals exist', async () => {
    const result = await detectDB(fix('hono-no-orm-js'))
    expect(result.value).toBe('unknown')
    expect(result.confidence).toBe('low')
  })

  it('finds D1 in the wrangler config, and Turso by its address', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedim-d1-'))
    const wrangler = path.join(dir, 'wrangler.jsonc')
    fs.writeFileSync(wrangler, '{\n  // "d1_databases": [{ "binding": "OLD" }]\n  "kv_namespaces": [{ "binding": "KV" }],\n  "d1_databases": [{ "database_name": "x", "binding": "MAIN" }]\n}')
    expect((await detectDB(dir)).evidence).toEqual(['D1 database "MAIN" in wrangler.jsonc'])
    fs.rmSync(wrangler)
    fs.writeFileSync(path.join(dir, 'wrangler.toml'), '[[d1_databases]]\nbinding = "DB"\n')
    expect((await detectDB(dir)).evidence).toEqual(['D1 database "DB" in wrangler.toml'])
    fs.writeFileSync(path.join(dir, 'package.json'), '{"devDependencies":{"better-sqlite3":"1"}}')
    expect((await detectDB(dir)).evidence).toEqual(['D1 database "DB" in wrangler.toml'])
    fs.rmSync(path.join(dir, 'package.json'))
    fs.rmSync(path.join(dir, 'wrangler.toml'))
    fs.writeFileSync(wrangler, '{ "d1_databases": [], "kv_namespaces": [{ "binding": "KV" }] }')
    expect((await detectDB(dir)).value).toBe('unknown')
    fs.writeFileSync(path.join(dir, '.env'), 'DATABASE_URL=libsql://x.turso.io?authToken=1')
    expect(await detectDB(dir)).toMatchObject({ value: 'sqlite', evidence: [expect.stringContaining('@libsql/client')] })
    fs.rmSync(dir, { recursive: true })
  })

  it('returns unknown for empty directory', async () => {
    const result = await detectDB(fix('empty'))
    expect(result.value).toBe('unknown')
  })

  it('reads the provider from a Prisma schema', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedim-db-'))
    fs.mkdirSync(path.join(dir, 'prisma'))
    fs.writeFileSync(
      path.join(dir, 'prisma/schema.prisma'),
      'generator client {\n  provider = "prisma-client-js"\n}\ndatasource db {\n  // provider = "sqlite"\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n',
    )
    expect((await detectDB(dir)).value).toBe('postgres')
    fs.rmSync(dir, { recursive: true })
  })

  it('skips commented-out DATABASE_URL lines', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sedim-db-'))
    fs.writeFileSync(
      path.join(dir, '.env'),
      '# DATABASE_URL=postgres://old\nexport DATABASE_URL="mysql://new"\n',
    )
    expect((await detectDB(dir)).value).toBe('mysql')
    fs.rmSync(dir, { recursive: true })
  })
})
