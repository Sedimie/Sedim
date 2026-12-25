import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { refreshLinks } from '../../src/commands/links'
import { detect } from '../../src/detector/index'
import { recordFeatures } from '../../src/writer/stamped'

let dir: string
const links = () => readFile(path.join(dir, 'src/sedim/auth/links.ts'), 'utf8')
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'sedim-links-'))
  await mkdir(path.join(dir, 'src/sedim/auth'), { recursive: true })
  await mkdir(path.join(dir, 'src/sedim/jobs'), { recursive: true })
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { express: '5', 'drizzle-orm': '0.45', pg: '8' }, devDependencies: { typescript: '5' } }))
  await writeFile(path.join(dir, 'src/index.ts'), "import express from 'express'\nconst app = express()\napp.listen(1)\n")
  await writeFile(path.join(dir, 'src/sedim/jobs/engine.ts'), '')
  await recordFeatures(dir, 'auth', ['email-password', 'headless'])
  await recordFeatures(dir, 'jobs', ['always-on'])
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('connects a module that was there before, and keeps what the user changed', async () => {
  const ctx = await detect(dir)
  expect((await refreshLinks(ctx, 'jobs')).join()).toContain('sedim upgrade auth') // from before there were links

  await writeFile(path.join(dir, 'src/sedim/auth/links.ts'), await readFile(path.resolve(__dirname, '../../../auth/src/templates/links.ts'), 'utf8').then(t => t.replaceAll(".js'", "'")))
  const { recordStamped } = await import('../../src/writer/stamped')
  await recordStamped(dir, 'src/sedim/auth/links.ts', await links())
  expect((await refreshLinks(ctx, 'jobs')).join()).toContain('auth is now connected with jobs')
  expect(await links()).toContain('jobs.add')
  expect(await readFile(path.join(dir, 'src/sedim/auth/jobs.ts'), 'utf8')).toContain('sendQueuedEmail')
  expect(await refreshLinks(ctx, 'jobs')).toEqual([])

  await writeFile(path.join(dir, 'src/sedim/auth/links.ts'), `${await links()}// mine\n`)
  await refreshLinks(ctx, 'jobs')
  expect(await links()).toContain('// mine')
})
