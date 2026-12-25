import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DetectedContext, Framework } from '@sedim/core'
import { afterAll, describe, expect, it } from 'vitest'
import { createChatPlanConfig } from '../plan-config'

const withAuth = mkdtempSync(path.join(tmpdir(), 'sedim-chat-'))
mkdirSync(path.join(withAuth, 'src/sedim/auth'), { recursive: true })
writeFileSync(path.join(withAuth, 'src/sedim/auth/config.ts'), '')
afterAll(() => rmSync(withAuth, { recursive: true }))

const context = (framework: Framework, change: object = {}) =>
  ({
    projectRoot: withAuth,
    language: { value: 'typescript' },
    framework: { value: framework },
    orm: { value: 'drizzle' },
    db: { value: 'postgres', evidence: [] },
    structure: { srcDir: 'src' },
    supports: ['feature-blocks'],
    ...change,
  }) as unknown as DetectedContext
const files = (ctx: DetectedContext, features: string[]) => createChatPlanConfig(ctx, features).templates.map(t => t.outputPath(ctx))

describe('createChatPlanConfig', () => {
  it('installs only what was picked', () => {
    const plan = createChatPlanConfig(context('nextjs'), ['single-server', 'headless'])
    expect(plan.dependencies).toEqual([])
    expect(files(context('nextjs'), ['single-server', 'headless']).some(f => f.endsWith('.css'))).toBe(false)
    expect(createChatPlanConfig(context('nextjs'), ['redis', 'styled']).dependencies).toEqual(['ioredis'])
  })

  it('brings the database file when it is installed without auth', () => {
    expect(files(context('express'), ['own-users'])).toContain('src/db/index.ts')
    expect(files(context('express', { structure: { srcDir: 'src', dbFile: 'src/lib/db.ts' } }), ['own-users'])).not.toContain('src/db/index.ts')
    expect(files(context('express'), [])).not.toContain('src/db/index.ts')
  })

  it('adds the server bridge and routes each framework needs', () => {
    for (const framework of ['express', 'fastify'] as const) expect(files(context(framework), [])).toContain('src/sedim/chat/node.ts')
    expect(files(context('hono'), [])).not.toContain('src/sedim/chat/node.ts')
    expect(files(context('nextjs'), [])).toContain('src/app/api/chat/[...all]/route.ts')
    expect(createChatPlanConfig(context('hono'), []).injections).toHaveLength(2)
  })

  it('says what is missing before anything is written', () => {
    const problems = (change: object) => createChatPlanConfig(context('express', change), [])._unsupportedReasons?.join(' ')
    expect(problems({})).toBeUndefined()
    expect(problems({ projectRoot: tmpdir() })).toContain('sedim add auth')
    expect(problems({ supports: undefined })).toContain('newer Sedim')
    expect(problems({ db: { value: 'mysql', evidence: ['"@planetscale/database" in dependencies'] } })).toContain('mysql2')
    expect(problems({ language: { value: 'javascript' } })).toContain('TypeScript')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const framework of ['nextjs', 'express', 'hono', 'fastify'] as const) {
      const ctx = context(framework)
      const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v({ ...ctx, codeArchitecture: {} })) : v))
      const features = ['redis', 'styled']
      expect(show(compiled.createChatPlanConfig(ctx, features)), 'run: pnpm --filter @sedim/chat build:plan').toBe(show(createChatPlanConfig(ctx, features)))
    }
  })
})
