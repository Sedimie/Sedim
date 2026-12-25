import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DetectedContext, Framework } from '@sedim/core'
import { afterAll, describe, expect, it } from 'vitest'
import { createNotificationsPlanConfig } from '../plan-config'

const withAuth = mkdtempSync(path.join(tmpdir(), 'sedim-notifications-'))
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
const files = (ctx: DetectedContext, features: string[]) => createNotificationsPlanConfig(ctx, features).templates.map(t => t.outputPath(ctx))

const linksOf = (features: string[]) => createNotificationsPlanConfig(context('express'), features).templates.find(t => t.outputPath(context('express')).endsWith('/links.ts'))?.links

describe('createNotificationsPlanConfig', () => {
  it('installs only what was picked', () => {
    const plan = createNotificationsPlanConfig(context('nextjs'), ['sedim-auth', 'headless'])
    expect(plan.dependencies).toEqual([])
    expect(plan.schemaTables).not.toContain('notification_devices')
    expect(files(context('nextjs'), []).some(f => /css$|push|email/.test(f))).toBe(false)
    const all = files(context('nextjs'), ['email', 'push', 'styled'])
    for (const file of ['src/sedim/notifications/email.ts', 'src/sedim/notifications/push.ts', 'public/push-sw.js', 'src/sedim/notifications/ui/notifications.css']) expect(all).toContain(file)
  })

  it('works without auth, and then brings the database file', () => {
    const alone = context('express', { projectRoot: tmpdir() })
    expect(createNotificationsPlanConfig(alone, [])._unsupportedReasons?.join()).toContain('own-users')
    expect(createNotificationsPlanConfig(alone, ['own-users', 'email', 'push'])._unsupportedReasons).toBeUndefined()
    expect(files(alone, ['own-users'])).toEqual(expect.arrayContaining(['src/db/index.ts', 'src/sedim/notification-users.ts']))
    expect(files(context('express'), [])).not.toContain('src/db/index.ts')
  })

  it('connects with jobs and chat when there is something to connect', () => {
    expect(linksOf(['email', 'push'])).toEqual(['alone'])
    for (const name of ['jobs', 'chat']) {
      mkdirSync(path.join(withAuth, `src/sedim/${name}`), { recursive: true })
      writeFileSync(path.join(withAuth, `src/sedim/${name}/links.ts`), '')
    }
    expect(linksOf(['email', 'push'])).toEqual(['jobs', 'chat'])
    expect(linksOf(['email'])).toEqual(['jobs'])
    expect(linksOf([])).toEqual([])
    for (const name of ['jobs', 'chat']) rmSync(path.join(withAuth, `src/sedim/${name}`), { recursive: true })
  })

  it('says what is missing before anything is written', () => {
    const problems = (change: object) => createNotificationsPlanConfig(context('express', change), [])._unsupportedReasons?.join(' ')
    expect(problems({})).toBeUndefined()
    expect(problems({ supports: undefined })).toContain('newer Sedim')
    expect(problems({ db: { value: 'sqlite', evidence: ['D1 database "DB" in wrangler.toml'] } })).toContain('Cloudflare')
    expect(problems({ language: { value: 'javascript' } })).toContain('TypeScript')
  })

  it('has an up to date compiled copy, which is what the CLI runs', async () => {
    // @ts-expect-error compiled by tsup, without types
    const compiled = await import('../../planConfig/plan-config.js')
    for (const framework of ['nextjs', 'express', 'hono', 'fastify'] as const) {
      const ctx = context(framework)
      const show = (plan: unknown) => JSON.stringify(plan, (_, v) => (typeof v === 'function' ? String(v({ ...ctx, codeArchitecture: {} })) : v))
      const features = ['email', 'push', 'styled']
      expect(show(compiled.createNotificationsPlanConfig(ctx, features)), 'run: pnpm --filter @sedim/notifications build:plan').toBe(show(createNotificationsPlanConfig(ctx, features)))
    }
  })
})
