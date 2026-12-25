import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DetectedContext, Framework } from '@sedim/core'
import { afterAll, describe, expect, it } from 'vitest'
import { createJobsPlanConfig } from '../plan-config'

const root = mkdtempSync(path.join(tmpdir(), 'sedim-jobs-'))
mkdirSync(path.join(root, 'src/sedim/auth'), { recursive: true })
afterAll(() => rmSync(root, { recursive: true }))

const context = (framework: Framework, change: object = {}) =>
  ({
    projectRoot: root,
    language: { value: 'typescript' },
    framework: { value: framework },
    orm: { value: 'drizzle' },
    db: { value: 'postgres', evidence: [] },
    structure: { srcDir: 'src' },
    supports: ['feature-blocks'],
    ...change,
  }) as unknown as DetectedContext
const files = (ctx: DetectedContext, features: string[]) => createJobsPlanConfig(ctx, features).templates.map(t => t.outputPath(ctx))

describe('createJobsPlanConfig', () => {
  it('starts the jobs where each framework can', () => {
    expect(createJobsPlanConfig(context('express'), ['always-on']).injections).toHaveLength(2)
    expect(files(context('nextjs'), ['always-on'])).toContain('src/instrumentation.ts')
    expect(files(context('nextjs'), ['serverless'])).toContain('src/app/api/jobs/run/route.ts')
    expect(files(context('nextjs'), ['serverless'])).not.toContain('src/instrumentation.ts')
  })

  it('adds a line to an instrumentation file that is there', () => {
    const file = path.join(root, 'src/instrumentation.ts')
    writeFileSync(file, 'export const register = () => {}\n')
    expect(createJobsPlanConfig(context('nextjs'), [])._unsupportedReasons?.join()).toContain('function register')
    writeFileSync(file, 'export async function register(): Promise<void> {\n  other()\n}\n')
    const plan = createJobsPlanConfig(context('nextjs'), [])
    expect(plan._unsupportedReasons).toBeUndefined()
    expect(plan.injections[0]?.variants.nextjs?.anchor).toBe('function register(): Promise<void> {')
    expect(files(context('nextjs'), [])).not.toContain('src/instrumentation.ts')
    writeFileSync(file, "export function register() {\n  void import('./sedim/jobs')\n}\n")
    expect(createJobsPlanConfig(context('nextjs'), ['serverless'])._unsupportedReasons?.join()).toContain('Remove that line')
    rmSync(file)
  })

  it('connects with auth once auth can', () => {
    const links = () => createJobsPlanConfig(context('express'), []).templates.find(t => t.links)?.links
    expect(links()).toEqual([])
    writeFileSync(path.join(root, 'src/sedim/auth/links.ts'), '')
    expect(links()).toEqual(['auth'])
    rmSync(path.join(root, 'src/sedim/auth/links.ts'))
  })

  it('says what does not work before anything is written', () => {
    const problems = (change: object, features: string[] = []) => createJobsPlanConfig(context('hono', change), features)._unsupportedReasons?.join(' ')
    expect(problems({})).toBeUndefined()
    expect(problems({ supports: undefined })).toContain('newer Sedim')
    expect(problems({ db: { value: 'sqlite', evidence: ['D1 database "DB" in wrangler.toml'] } })).toContain('Cloudflare')
    expect(problems({}, ['serverless'])).toContain('Next.js')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const framework of ['nextjs', 'express', 'hono', 'fastify'] as const) {
      const ctx = context(framework)
      const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v({ ...ctx, codeArchitecture: {} })) : v))
      expect(show(compiled.createJobsPlanConfig(ctx, ['always-on'])), 'run: pnpm --filter @sedim/jobs build:plan').toBe(show(createJobsPlanConfig(ctx, ['always-on'])))
    }
  })
})
