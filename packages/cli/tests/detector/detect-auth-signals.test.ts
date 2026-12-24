import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { detectAuthSignals } from '../../src/detector/detect-auth-signals'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fix = (name: string) => path.resolve(__dirname, '../../../../apps/playground', name)

describe('detectAuthSignals', () => {
  it('detects existing auth from next-auth dep and auth file', async () => {
    const result = await detectAuthSignals(fix('nextjs-existing-auth'))
    expect(result.existingAuthDetected).toBe(true)
    expect(result.authSignals.some(s => s.includes('next-auth'))).toBe(true)
    expect(result.authSignals.some(s => s.includes('src/lib/auth.ts'))).toBe(true)
  })

  it('detects auth column signals from schema', async () => {
    const result = await detectAuthSignals(fix('nextjs-existing-auth'))
    expect(result.authSignals.some(s => s.includes('password_hash'))).toBe(true)
    expect(result.authSignals.some(s => s.includes('session_token'))).toBe(true)
  })

  it('detects probable user table from schema', async () => {
    const result = await detectAuthSignals(fix('nextjs-existing-auth'))
    expect(result.probableUserTable).toBe('users')
    expect(result.tables).toContain('users')
    expect(result.tables).toContain('sessions')
  })

  it('returns no auth signals for clean project', async () => {
    const result = await detectAuthSignals(fix('nextjs-drizzle-ts'))
    expect(result.existingAuthDetected).toBe(false)
    expect(result.authSignals).toHaveLength(0)
  })

  it('returns empty signals for empty directory', async () => {
    const result = await detectAuthSignals(fix('empty'))
    expect(result.existingAuthDetected).toBe(false)
    expect(result.tables).toHaveLength(0)
  })
})

describe('user table migration', () => {
  async function analyse(schema: string, file = 'src/db/schema.ts') {
    const dir = await mkdtemp(path.join(tmpdir(), 'sedim-schema-'))
    try {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
      await writeFile(path.join(dir, file), schema)
      return (await detectAuthSignals(dir)).userTableAnalysis
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  it.each([
    ['pg', '"app_user"', 'locked_at TIMESTAMPTZ', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'],
    ['mysql', '`app_user`', 'locked_at DATETIME', 'created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
    ['sqlite', '"app_user"', 'locked_at INTEGER', 'created_at INTEGER NOT NULL DEFAULT 0'],
  ])('writes %s SQL for the real table name', async (dialect, table, locked, created) => {
    const result = await analyse(
      `export const user = ${dialect}Table('app_user', {
  id: text('id').primaryKey(),
  emailVerified: integer('email_verified', { mode: 'boolean' }),
  email: text('email').notNull(),
})`,
    )
    expect(result.status).toBe('needs-migration')
    expect(result.missingColumns).not.toContain('email_verified')
    expect(result.alterStatements).toContain(`ALTER TABLE ${table} ADD COLUMN ${locked};`)
    expect(result.alterStatements).toContain(`ALTER TABLE ${table} ADD COLUMN ${created};`)
    expect(result.alterStatements.join()).not.toContain('IF NOT EXISTS')
  })

  it('lists missing columns without SQL for Prisma', async () => {
    const result = await analyse('model User {\n  id String @id\n  email String\n}\n', 'prisma/schema.prisma')
    expect(result.missingColumns).toContain('password_hash')
    expect(result.alterStatements).toEqual([])
  })
})
