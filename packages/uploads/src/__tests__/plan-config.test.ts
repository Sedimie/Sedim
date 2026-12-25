import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DetectedContext, Framework } from '@sedim/core'
import { afterAll, describe, expect, it } from 'vitest'
import { createUploadsPlanConfig } from '../plan-config'

const withAuth = mkdtempSync(path.join(tmpdir(), 'sedim-uploads-'))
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
const files = (ctx: DetectedContext, features: string[]) => createUploadsPlanConfig(ctx, features).templates.map(t => t.outputPath(ctx))

describe('createUploadsPlanConfig', () => {
  it('installs only what was picked', () => {
    const disk = createUploadsPlanConfig(context('nextjs'), ['sedim-auth', 'disk', 'headless'])
    expect(disk.dependencies).toEqual([])
    expect(disk.envVars).toEqual([])
    expect(files(context('nextjs'), ['disk']).some(f => /css$|s3/.test(f))).toBe(false)
    expect(files(context('nextjs'), ['s3', 'styled'])).toEqual(expect.arrayContaining(['src/sedim/uploads/s3.ts', 'src/sedim/uploads/ui/uploads.css']))
  })

  it('works without auth, and then brings the database file', () => {
    const alone = context('express', { projectRoot: tmpdir() })
    expect(createUploadsPlanConfig(alone, [])._unsupportedReasons?.join()).toContain('own-users')
    expect(createUploadsPlanConfig(alone, ['own-users', 's3'])._unsupportedReasons).toBeUndefined()
    expect(files(alone, ['own-users'])).toEqual(expect.arrayContaining(['src/db/index.ts', 'src/sedim/upload-users.ts']))
    expect(files(context('express'), [])).not.toContain('src/db/index.ts')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const framework of ['nextjs', 'express', 'hono', 'fastify'] as const) {
      const ctx = context(framework)
      const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v({ ...ctx, codeArchitecture: {} })) : v))
      const features = ['s3', 'styled']
      expect(show(compiled.createUploadsPlanConfig(ctx, features)), 'run: pnpm --filter @sedim/uploads build:plan').toBe(show(createUploadsPlanConfig(ctx, features)))
    }
  })
})
