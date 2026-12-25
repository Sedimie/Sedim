import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DetectedContext, InstallPlan } from '../../src/planning/types'
import { addToPrisma, finishTables, fitTables } from '../../src/writer/own-tables'

let dir: string
beforeEach(async () => void (dir = await mkdtemp(path.join(tmpdir(), 'sedim-tables-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

const put = async (file: string, text: string) => {
  await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
  await writeFile(path.join(dir, file), text)
}
const get = (file: string) => readFile(path.join(dir, file), 'utf8')
const stamped = (dialect: string) => readFile(path.resolve(import.meta.dirname, `../../../auth/src/schema/${dialect}`), 'utf8')

async function add(own: string, dialect = 'drizzle-sqlite.ts') {
  await put('src/db/schema.ts', own)
  const ctx = { projectRoot: dir, structure: { srcDir: 'src' }, orm: { value: 'drizzle' }, db: { value: 'sqlite' } } as DetectedContext
  const file = { path: 'src/sedim/auth/schema.ts', templateKey: 'x', content: await stamped(dialect), overwriteStrategy: 'skip' as const }
  const { conflicts, ownUsers } = await fitTables(ctx, [file])
  const plan = { filesToCreate: [file], ownUsers } as unknown as InstallPlan
  return { conflicts, schema: file.content, finish: () => finishTables(ctx, plan) }
}

describe('a Drizzle project with tables of its own', () => {
  const own = (users: string) => `import { sqliteTable, text } from 'drizzle-orm/sqlite-core'\n\nexport const people = sqliteTable('users', {\n${users}\n})\n`

  it('keeps one users table, with the columns of both', async () => {
    const { conflicts, schema, finish } = await add(own("  id: text('id').primaryKey(),\n  email: text('email').notNull().unique(),\n  fullName: text('full_name').notNull(),"))
    expect(conflicts).toEqual([])
    expect(schema).toContain("import { people as users } from '../../db/schema'")
    expect(schema).not.toContain("sqliteTable('users'")
    const notes = await finish()
    expect(notes.join('\n')).toContain('signup does not fill in "fullName"')
    const text = await get('src/db/schema.ts')
    expect(text).toMatch(/fullName: text\('full_name'\)\.notNull\(\),\s+role/)
    expect(text).toContain("failedLoginAttempts: integer('failed_login_attempts').default(0)")
    expect(text).toContain("createdAt: integer('created_at', { mode: 'timestamp_ms' })")
    expect(text.slice(text.indexOf('role:'))).not.toContain('notNull') // drizzle-kit would empty the table
    expect(text).toMatch(/import \{ sqliteTable, text, integer \}/)
    await finish()
    expect(await get('src/db/schema.ts')).toBe(text)
  })

  it('takes uuid ids on Postgres', async () => {
    const { conflicts, schema } = await add("export const users = pgTable('users', {\n  id: uuid('id').primaryKey(),\n  email: text('email').notNull(),\n})\n", 'drizzle.ts')
    expect(conflicts).toEqual([])
    expect(schema).toContain("userId: uuid('user_id')")
    expect(schema).not.toContain("text('user_id')")
  })

  it('stops where it would break something', async () => {
    const reason = async (text: string) => (await add(text)).conflicts.map(c => `${c.level} ${c.description}`).join()
    expect(await reason(own("  id: integer('id').primaryKey(),\n  email: text('email'),"))).toMatch(/^full .*type text/)
    expect(await reason(own("  id: text('id'),\n  email: text('email'),\n  hash: text('password_hash'),"))).toMatch(/hash to passwordHash/)
    expect(await reason("export const mine = sqliteTable('sessions', { id: text('id') })")).toMatch(/Rename yours/)
    expect(await reason("export const users = sqliteTable('users', t => ({ id: t.text() }))")).toMatch(/plain object/)
  })
})

describe('Prisma', () => {
  it('adds what is missing, leaves the rest alone, and does it once', async () => {
    await put('package.json', '{}')
    await put('prisma/schema.prisma', 'datasource db {\n  provider = "sqlite"\n}\n\nmodel User {\n  id    String @id\n  email String @unique // mine\n  bio   String?\n}\n\nmodel Order {\n  id Int @id\n}\n')
    const notes = await addToPrisma(dir, await stamped('prisma.prisma'))
    const text = await get('prisma/schema.prisma')
    expect(notes).toHaveLength(2)
    expect(text).toContain('email String @unique // mine')
    expect(text.match(/^ +email /gm)).toHaveLength(2) // User and TeamInvite
    expect(text).toMatch(/bio {3}String\?\n[\s\S]*sessions +Session\[\]\n[\s\S]*?\}\n\nmodel Order/)
    expect(text).toContain('model Session {')
    expect(await addToPrisma(dir, await stamped('prisma.prisma'))).toEqual([])
    expect(await get('prisma/schema.prisma')).toBe(text)
  })

  it('adds a file to a schema folder, and stops at a model of someone else', async () => {
    await put('package.json', '{"prisma":{"schema":"db"}}')
    await put('db/main.prisma', 'model Session {\n  id Int @id\n}\n')
    const content = await stamped('prisma.prisma')
    const ctx = { projectRoot: dir } as DetectedContext
    const file = { path: 'src/sedim/auth/schema.prisma', templateKey: 'x', content, overwriteStrategy: 'skip' as const }
    expect((await fitTables(ctx, [file])).conflicts.map(c => c.file)).toEqual(['model Session in db/main.prisma'])
    // copied by hand from an earlier version: then it is ours
    await put('.sedim/base/src/sedim/auth/schema.prisma.txt', content)
    expect((await fitTables(ctx, [file])).conflicts).toEqual([])
    await addToPrisma(dir, content)
    expect(await get('db/sedim.prisma')).toContain('model User {')
  })
})
