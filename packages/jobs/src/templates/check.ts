// src/sedim/jobs/check.ts
// Checks background jobs with your database: npx tsx --test {{SRC_DIR}}/sedim/jobs/check.ts
// It adds jobs of its own, and never runs yours.
// #if postgres | mysql | mongodb
// It uses DATABASE_URL and updates the tables there, so point that to a test database.
// #endif

import assert from 'node:assert/strict'
// #if drizzle | prisma
import { execSync } from 'node:child_process'
// #endif
// #if sqlite
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
// #endif
import { after, before, test } from 'node:test'
import type { createJobs as Create, Definitions } from './engine'

// #if sqlite
const dir = mkdtempSync(path.join(tmpdir(), 'jobs-check-'))
process.env['DATABASE_URL'] = `file:${path.join(dir, 'test.db')}`
// #endif
/** New names in each run, because the database can keep the jobs of the last. */
const RUN = Date.now().toString(36)

let make: <const D extends Definitions>(definitions: D) => ReturnType<typeof Create<D>>
let app: typeof import('./index')
before(async () => {
  // #if drizzle
  execSync('npx drizzle-kit push --force', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if prisma
  execSync('npx prisma db push', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // loaded now, because it connects to the database. A mistake in one of your schedules shows up here
  app = await import('./index')
  const [{ createJobs }, { createJobsDb }, { jobsClient }] = await Promise.all([import('./engine'), import('./db'), import('../jobs-adapter')])
  make = definitions => createJobs({ definitions, client: jobsClient, connect: createJobsDb })
})
after(() => {
  // #if sqlite
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  // #endif
  // the database connection would keep this open
  setTimeout(() => process.exit(), 100).unref()
})

test('your jobs load', () => assert.ok(app.jobs))

test('a job runs once, with its input', async () => {
  const name = `check-once-${RUN}`
  const seen: unknown[] = []
  const jobs = make({ [name]: { run: (input: { word: string }) => void seen.push(input) } })
  const id = await jobs.add(name, { word: 'héllo 👋' }, { key: 'same' })
  assert.equal(await jobs.add(name, { word: 'again' }, { key: 'same' }), id)
  await jobs.runDue()
  await jobs.runDue()
  assert.deepEqual(seen, [{ word: 'héllo 👋' }])
  assert.equal((await jobs.find(id))?.state, 'done')
})

test('a job that fails is kept, and can be tried again', async () => {
  const name = `check-fail-${RUN}`
  let isBroken = true
  const jobs = make({ [name]: { attempts: 1, run: () => { if (isBroken) throw new Error('only a check') } } })
  const id = await jobs.add(name, null)
  await jobs.runDue()
  assert.equal((await jobs.find(id))?.error, 'only a check')
  assert.ok((await jobs.list('failed')).some(job => job.id === id))
  isBroken = false
  assert.ok(await jobs.retry(id))
  await jobs.runDue()
  assert.equal((await jobs.find(id))?.state, 'done')
})

test('a job waits for its time, and can be cancelled', async () => {
  const name = `check-later-${RUN}`
  const jobs = make({ [name]: { run: () => assert.fail('too early') } })
  const id = await jobs.add(name, null, { at: new Date(Date.now() + 3_600_000) })
  await jobs.runDue()
  assert.equal((await jobs.find(id))?.state, 'waiting')
  assert.ok(await jobs.cancel(id))
})
