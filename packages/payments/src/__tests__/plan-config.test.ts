import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DetectedContext, Framework } from '@sedim/core'
import { afterAll, describe, expect, it } from 'vitest'
import { createPaymentsPlanConfig } from '../plan-config'

const withAuth = mkdtempSync(path.join(tmpdir(), 'sedim-payments-'))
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
const files = (ctx: DetectedContext, features: string[]) => createPaymentsPlanConfig(ctx, features).templates.map(t => t.outputPath(ctx))

describe('createPaymentsPlanConfig', () => {
  it('takes the webhook before any body parser on Express', () => {
    const { injections } = createPaymentsPlanConfig(context('express'), ['sedim-auth'])
    expect(injections.map(i => i.variants.express)).toContainEqual({ payload: "app.use('/payments/webhook', paymentsRouter)", anchor: 'express()', position: 'after', exact: true })
    expect(createPaymentsPlanConfig(context('hono'), ['sedim-auth']).injections).toHaveLength(2)
  })

  it('needs an auth that can end a subscription', () => {
    const file = path.join(withAuth, 'src/sedim/auth/adapters/framework/framework-config.ts')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'export interface AuthConfig {}')
    expect(createPaymentsPlanConfig(context('express'), ['sedim-auth'])._unsupportedReasons?.join()).toContain('sedim upgrade auth')
    rmSync(file)
    expect(createPaymentsPlanConfig(context('express'), ['sedim-auth'])._unsupportedReasons).toBeUndefined()
  })

  it('works without auth, and then brings the database file', () => {
    const alone = context('express', { projectRoot: tmpdir() })
    expect(createPaymentsPlanConfig(alone, [])._unsupportedReasons?.join()).toContain('own-users')
    expect(createPaymentsPlanConfig(alone, ['own-users'])._unsupportedReasons).toBeUndefined()
    expect(files(alone, ['own-users'])).toEqual(expect.arrayContaining(['src/db/index.ts', 'src/sedim/payment-users.ts']))
    expect(files(context('express'), [])).not.toContain('src/db/index.ts')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const framework of ['nextjs', 'express', 'hono', 'fastify'] as const) {
      const ctx = context(framework)
      const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v({ ...ctx, codeArchitecture: {} })) : v))
      const features = ['styled']
      expect(show(compiled.createPaymentsPlanConfig(ctx, features)), 'run: pnpm --filter @sedim/payments build:plan').toBe(show(createPaymentsPlanConfig(ctx, features)))
    }
  })
})
