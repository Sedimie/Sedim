import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DetectedContext } from '../../src/planning/types'
import { addToDrizzleConfig } from '../../src/writer/drizzle-config'

const SCHEMA = 'src/sedim/auth/schema.ts'
let root: string
const add = (schema = SCHEMA, db = 'sqlite') =>
  addToDrizzleConfig(
    { projectRoot: root, db: { value: db }, structure: { srcDir: 'src' } } as unknown as DetectedContext,
    schema,
  )
const config = () => readFile(path.join(root, 'drizzle.config.ts'), 'utf8')
const given = (schema: string) => writeFile(path.join(root, 'drizzle.config.ts'), `export default { ${schema}, out: './x' }`)

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sedim-drizzle-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

describe('drizzle config', () => {
  it('writes one that covers later modules too', async () => {
    expect(await add()).toContain('written')
    expect(await config()).toContain("schema: './src/**/schema.ts'")
    expect(await add('src/sedim/chat/schema.ts')).toBeNull()
  })

  it('adds to the schema of the user and leaves the rest', async () => {
    await given("schema: './src/db/schema.ts'")
    await add()
    expect(await config()).toBe(`export default { schema: ['./src/db/schema.ts', './${SCHEMA}'], out: './x' }`)
    const once = await config()
    expect(await add()).toBeNull()
    expect(await config()).toBe(once)
  })

  it('adds chat when it already lists auth', async () => {
    await given("schema: './src/db/schema.ts'")
    await add()
    await add('src/sedim/chat/schema.ts')
    expect(await config()).toContain('./src/sedim/chat/schema.ts')
    expect(await config()).toContain(`./${SCHEMA}`)
    expect(await add('src/sedim/chat/schema.ts')).toBeNull()
  })

  it('adds to a list', async () => {
    await given('schema: ["./a.ts", "./b.ts"]')
    await add()
    expect(await config()).toBe(`export default { schema: ['./${SCHEMA}', "./a.ts", "./b.ts"], out: './x' }`)
  })

  it('says what to do when it cannot', async () => {
    await given('schema: tables')
    expect(await add()).toContain(`Add ./${SCHEMA}`)
    expect(await config()).toContain('schema: tables')
  })
})
