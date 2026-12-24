import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHealthPlanConfig } from '../../../../examples/health/src/plan-config'
import { detect } from '../../src/detector/index'
import { buildPlan } from '../../src/thinker/build-plan'
import { applyPlan } from '../../src/writer/apply-plan'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sedim-example-'))
  vi.stubEnv('SEDIM_LOCAL_PATH', path.join(repo, 'examples'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

async function plan(fixture: string) {
  await cp(path.join(repo, 'apps/playground', fixture), dir, {
    recursive: true,
    filter: from => !from.includes('node_modules'),
  })
  const ctx = await detect(dir)
  return { ctx, config: createHealthPlanConfig(ctx, []) }
}

describe('examples/health', () => {
  it('installs into an Express app: writes the file, the import and the route', async () => {
    const { ctx, config } = await plan('express-prisma-ts')
    await applyPlan(dir, await buildPlan(ctx, config, []))

    expect(await readFile(path.join(dir, 'src/sedim/health/health-check.ts'), 'utf8')).toContain('healthHandler')
    const app = await readFile(path.join(dir, 'src/app.ts'), 'utf8')
    expect(app).toContain(`import { healthHandler } from './sedim/health/health-check'`)
    expect(app.indexOf(`app.get('/health', healthHandler)`)).toBeGreaterThan(-1)
    expect(app.indexOf(`app.get('/health', healthHandler)`)).toBeLessThan(app.indexOf('app.listen'))
  })

  it('says why it cannot install on other frameworks', async () => {
    const { config } = await plan('hono-no-orm-js')
    expect(config._unsupportedReasons).toEqual(['The health module only supports Express.'])
  })
})
