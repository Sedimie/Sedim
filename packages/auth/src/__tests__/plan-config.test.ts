import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { createAuthPlanConfig } from '../plan-config.js'
import type { DetectedContext, PlanConfig } from '@sedim/core'

function createMockContext(overrides: Partial<DetectedContext> = {}): DetectedContext {
  return {
    projectRoot: '/mock/project',
    packageManager: 'npm',
    language: { value: 'typescript', confidence: 'high', evidence: [] },
    moduleSystem: { value: 'esm', confidence: 'high', evidence: [] },
    framework: { value: 'nextjs', confidence: 'high', evidence: [] },
    orm: { value: 'drizzle', confidence: 'high', evidence: [] },
    db: { value: 'postgres', confidence: 'high', evidence: [] },
    structure: { srcDir: 'src', routeEntrypoints: ['src/app'], middlewareCandidates: [] },
    schema: { tables: [], probableUserTable: null, authSignals: [], existingAuthDetected: false },
    codeArchitecture: {
      routerStyle: 'file-based',
      layoutStyle: 'app-router',
      appEntrypoint: null,
      apiDir: 'src/app/api',
      providersFile: null,
      hasBarrelExports: false,
      importStyle: 'named',
      injectionAnchors: {},
    },
    runtime: { nodeVersion: null },
    conflicts: { level: 'none', existingAuthDetected: false, signals: [] },
    ...overrides,
  }
}

describe('createAuthPlanConfig template and feature mapping', () => {
  it('takes MySQL, but not the driver of PlanetScale', () => {
    const reasons = (evidence: string) => {
      const ctx = createMockContext({ supports: ['feature-blocks'], db: { value: 'mysql', confidence: 'high', evidence: [evidence] } } as Partial<DetectedContext>)
      return (createAuthPlanConfig(ctx, ['email-password']) as { _unsupportedReasons?: string[] })._unsupportedReasons
    }
    expect(reasons('"mysql2" in dependencies')).toBeUndefined()
    expect(reasons('"@planetscale/database" in dependencies')).toEqual([expect.stringContaining('mysql2')])
  })

  it('brings queries of its own for MongoDB, which has no ORM', () => {
    const plan = (orm: string, supports?: string[]) =>
      createAuthPlanConfig(
        createMockContext({ orm: { value: orm, confidence: 'high', evidence: [] }, db: { value: 'mongodb', confidence: 'high', evidence: [] }, supports } as Partial<DetectedContext>),
        ['email-password'],
      ) as PlanConfig & { _unsupportedReasons?: string[] }
    const { templates, dependencies, _unsupportedReasons } = plan('none', ['feature-blocks'])
    expect(_unsupportedReasons).toBeUndefined()
    const keys = templates.map(t => t.templateKey)
    expect(keys).toEqual(expect.arrayContaining(['auth/adapters/mongodb', 'auth/templates/adapter/mongodb', 'auth/templates/db/mongo']))
    expect(keys.join()).not.toMatch(/schema|db\/client/)
    expect(dependencies).toContain('mongodb')
    expect(plan('none')._unsupportedReasons).toEqual([expect.stringContaining('newer Sedim')])
    expect(plan('prisma', ['feature-blocks'])._unsupportedReasons).toEqual([expect.stringContaining('not Prisma')])
  })

  it('installs what a Worker can run when the database is D1', () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'sedim-d1-'))
    const plan = (flags: string, framework = 'hono') => {
      writeFileSync(path.join(projectRoot, 'wrangler.toml'), flags)
      const ctx = createMockContext({
        projectRoot,
        framework: { value: framework, confidence: 'high', evidence: [] },
        db: { value: 'sqlite', confidence: 'high', evidence: ['D1 database "DB" in wrangler.toml'] },
      } as Partial<DetectedContext>)
      return createAuthPlanConfig(ctx, ['email-password']) as PlanConfig & { _unsupportedReasons?: string[] }
    }
    const { templates, dependencies, envVars, _unsupportedReasons } = plan('compatibility_date = "2026-01-15"\ncompatibility_flags = ["nodejs_compat"]')
    expect(_unsupportedReasons).toBeUndefined()
    expect(templates.map(t => t.templateKey)).toEqual(expect.arrayContaining(['auth/core/hash-password-workers', 'auth/templates/adapter/d1']))
    expect(dependencies.join()).not.toContain('argon2')
    expect(envVars.map(e => e.key)).not.toContain('DATABASE_URL')
    expect(plan('')._unsupportedReasons).toEqual([expect.stringContaining('nodejs_compat')])
    expect(plan('compatibility_date = "2024-09-23"\ncompatibility_flags = ["nodejs_compat"]')._unsupportedReasons).toEqual([expect.stringContaining('compatibility_date')])
    expect(plan('compatibility_date = "2026-01-15" # nodejs_compat', 'express')._unsupportedReasons).toEqual([expect.stringContaining('Hono')])
    rmSync(projectRoot, { recursive: true })
  })

  it('rejects unsupported javascript-only projects', () => {
    const ctx = createMockContext({
      language: { value: 'javascript', confidence: 'high', evidence: [] },
    })
    const plan = createAuthPlanConfig(ctx, ['email-password']) as any
    expect(plan._unsupportedReasons).toContain(
      'JavaScript-only projects are not yet supported. Auth requires TypeScript.',
    )
  })

  it('rejects unsupported orm = none', () => {
    const ctx = createMockContext({
      orm: { value: 'none', confidence: 'high', evidence: [] },
    })
    const plan = createAuthPlanConfig(ctx, ['email-password']) as any
    expect(plan._unsupportedReasons).toContain(
      'No ORM detected. Auth requires Drizzle or Prisma, or MongoDB.',
    )
  })

  it('maps Next.js App Router route templates correctly', () => {
    const ctx = createMockContext()
    const plan = createAuthPlanConfig(ctx, ['email-password'])
    expect((plan as any)._unsupportedReasons).toBeUndefined()

    const templateKeys = plan.templates.map(t => t.templateKey)
    expect(templateKeys).toContain('auth/core/hash-password')
    expect(templateKeys).toContain('auth/core/session')
    expect(templateKeys).toContain('auth/core/email-transport')
    expect(templateKeys).toContain('auth/adapters/framework/nextjs')

    const nextAdapter = plan.templates.find(t => t.templateKey === 'auth/adapters/framework/nextjs')
    expect(nextAdapter).toBeDefined()
    expect(nextAdapter?.outputPath(ctx)).toBe('src/sedim/auth/adapters/framework/nextjs.ts')
  })

  it('maps Express routing and middleware templates correctly', () => {
    const ctx = createMockContext({
      framework: { value: 'express', confidence: 'high', evidence: [] },
      orm: { value: 'prisma', confidence: 'high', evidence: [] },
      codeArchitecture: {
        routerStyle: 'express-router',
        layoutStyle: 'flat',
        appEntrypoint: 'src/app.ts',
        apiDir: null,
        providersFile: null,
        hasBarrelExports: false,
        importStyle: 'named',
        injectionAnchors: {},
      },
    })
    const plan = createAuthPlanConfig(ctx, ['email-password'])
    const templateKeys = plan.templates.map(t => t.templateKey)
    expect(templateKeys).toContain('auth/adapters/framework/express')
    expect(templateKeys).toContain('auth/adapters/prisma')
    expect(templateKeys).toContain('auth/schema/prisma')
  })

  it('maps Hono routing and middleware templates correctly', () => {
    const ctx = createMockContext({
      framework: { value: 'hono', confidence: 'high', evidence: [] },
      orm: { value: 'drizzle', confidence: 'high', evidence: [] },
      codeArchitecture: {
        routerStyle: 'hono-routes',
        layoutStyle: 'flat',
        appEntrypoint: 'src/index.ts',
        apiDir: null,
        providersFile: null,
        hasBarrelExports: false,
        importStyle: 'named',
        injectionAnchors: {},
      },
    })
    const plan = createAuthPlanConfig(ctx, ['email-password'])
    const templateKeys = plan.templates.map(t => t.templateKey)
    expect(templateKeys).toContain('auth/adapters/framework/hono')
    expect(templateKeys).toContain('auth/adapters/drizzle')
    expect(templateKeys).toContain('auth/schema/drizzle')
  })

  it('maps themed UI token templates when themed UI tier is selected', () => {
    const ctx = createMockContext()
    const planModern = createAuthPlanConfig(ctx, ['email-password', 'themed', 'modern'])
    const modernKeys = planModern.templates.map(t => t.templateKey)
    expect(modernKeys).toContain('auth/ui/themed/modern-tokens.css')
    expect(modernKeys).toContain('auth/ui/themed/LoginForm')
    expect(modernKeys).toContain('auth/ui/themed/SignupForm')

    const planMinimal = createAuthPlanConfig(ctx, ['email-password', 'themed', 'minimal'])
    const minimalKeys = planMinimal.templates.map(t => t.templateKey)
    expect(minimalKeys).toContain('auth/ui/themed/minimal-tokens.css')

    const planColorful = createAuthPlanConfig(ctx, ['email-password', 'themed', 'colorful'])
    const colorfulKeys = planColorful.templates.map(t => t.templateKey)
    expect(colorfulKeys).toContain('auth/ui/themed/colorful-tokens.css')
  })

  it('maps OAuth and OIDC dependencies and env vars when oauth is selected', () => {
    const ctx = createMockContext()
    const plan = createAuthPlanConfig(ctx, ['email-password', 'oauth-google', 'oauth-github'])
    expect(plan.dependencies).toContain('jose')
    const envKeys = plan.envVars.map(e => e.key)
    expect(envKeys).toContain('GOOGLE_CLIENT_ID')
    expect(envKeys).toContain('GOOGLE_CLIENT_SECRET')
    expect(envKeys).toContain('GITHUB_CLIENT_ID')
    expect(envKeys).toContain('GITHUB_CLIENT_SECRET')
  })

  it('leaves out files and packages of unselected features only when the CLI can cut their code', () => {
    const keys = (ctx: DetectedContext) => {
      const plan = createAuthPlanConfig(ctx, ['email-password', 'headless'])
      return [...plan.templates.map(t => t.templateKey), ...plan.dependencies]
    }
    const unused = ['auth/core/jwt', 'auth/core/oidc', 'auth/core/totp', 'auth/core/rbac', 'jose', 'auth/adapters/framework/teams', 'auth/adapters/framework/passkeys', '@simplewebauthn/server@13']
    expect(keys(createMockContext())).toEqual(expect.arrayContaining(unused))
    const trimmed = keys({ ...createMockContext(), supports: ['feature-blocks'] })
    expect(trimmed.filter(k => unused.includes(k))).toEqual([])
    expect(trimmed).toContain('auth/core/hash-password')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const features of [['email-password', 'headless'], ['magic-link', 'oauth-github', 'totp', 'jwt', 'themed', 'modern']]) {
      for (const supports of [undefined, ['feature-blocks' as const]]) {
        const ctx = { ...createMockContext(), supports }
        const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v(ctx)) : v))
        expect(show(compiled.createAuthPlanConfig(ctx, features)), 'run: pnpm --filter @sedim/auth build:plan').toBe(show(createAuthPlanConfig(ctx, features)))
      }
    }
  })

  it('generates required email dependencies when email features are selected', () => {
    const ctx = createMockContext()
    const plan = createAuthPlanConfig(ctx, ['email-password'])
    expect(plan.dependencies).toContain('nodemailer')
    expect(plan.devDependencies).toContain('@types/nodemailer')
  })
})
