// What the test app gets for the module jobs: jobs that write down what they did, and routes that add them.
import type { Database, Orm } from './app.mts'

const DRIZZLE = {
  sqlite: ['sqlite', 'sqliteTable', 'text'],
  postgres: ['pg', 'pgTable', 'text'],
  mysql: ['mysql', 'mysqlTable', 'varchar'],
} as const

/** SQLite locks the whole file for an open transaction, so its guide says to keep the id of the job instead. */
export const hasTransactions = (database: Database, orm: Orm) => database !== 'sqlite' && orm !== 'none'

/** With transactions, nothing keeps `effects` unique, so work that was done twice shows. */
export function jobsApp(database: Database, orm: Orm): Record<string, string> {
  const files: Record<string, string> = {
    'src/sedim/jobs/jobs.ts': `import { setTimeout as sleep } from 'node:timers/promises'
import { appendFileSync } from 'node:fs'
import { jobs } from './index'
import type { Definitions, JobSettings } from './engine'
import { record, together } from '../../effects'

const pause = () => sleep(Math.random() * 40)
const attempts = 1e6

export const appJobs = {
  // its work is outside of the database, so it can only be sure to happen, not to happen once
  outside: { attempts, run: async ({ ref }: { ref: string }) => { await pause(); appendFileSync(process.env.JOBS_LOG!, ref + '\\n'); await pause() } },
  counted: { attempts, run: async ({ ref }: { ref: string }, job) => {
    await pause()
    if (job.attempt === 1 && ref.endsWith('0')) throw new Error('fails the first time')
    await together(async tx => { await record(tx, 'counted', ref, job.id); await pause(); await job.done(tx) }, job.id)
  } },
  // adds the next job, in the transaction that ends this one
  chain: { attempts, run: async ({ ref }: { ref: string }, job) => {
    await together(async tx => { await jobs.add('counted', { ref: 'after-' + ref }, { key: 'after-' + ref, ...(tx && { tx }) }); await job.done(tx) }, job.id)
  } },
  minute: { attempts, cron: '* * * * *', run: async ({ at }: { at: string }, job) => {
    await together(async tx => { await record(tx, 'minute', at, at); await job.done(tx) }, at)
  } },
} satisfies Definitions

export const settings: JobSettings = { leaseMs: 3000, pollMs: 200 }
`,
    'src/jobs-routes.ts': `import { Router } from 'express'
import { all, record, together } from './effects'
import { jobs } from './sedim/jobs'

export const jobsRoutes = Router()
jobsRoutes.post('/work', async (req, res) => {
  const { kind, ref } = req.body
  res.json({ id: await jobs.add(kind as 'counted', { ref }, { key: ref }) })
})
// an order and its job are stored together, or neither is
jobsRoutes.post('/order', async (req, res) => {
  const { ref, isRefused } = req.body
  await together(async tx => {
    await record(tx, 'order', ref, ref)
    await jobs.add('counted', { ref }, { key: ref, ...(tx && { tx }) })
    if (isRefused) throw new Error('refused')
  }, ref).catch(err => { if (!isRefused) throw err })
  res.json({ ok: true })
})
jobsRoutes.get('/state', async (_req, res) => {
  const [waiting, running, failed] = await Promise.all([jobs.list('waiting', 5000), jobs.list('running'), jobs.list('failed')])
  res.json({ open: [...waiting, ...running].filter(job => !['minute', 'uploads.clean-up', 'payments.check'].includes(job.name)), failed, effects: await all() })
})
`,
  }
  if (orm === 'none') {
    files['src/effects.ts'] = `import { mongo } from './sedim/mongo'

const effects = mongo.collection<{ _id: string; kind: string; ref: string }>('effects')
export const together = async (work: (tx: any) => Promise<void>, _id: string) => work(null)
export const record = async (_tx: unknown, kind: string, ref: string, id: string) => void (await effects.updateOne({ _id: kind + id }, { $set: { kind, ref } }, { upsert: true }))
export const all = () => effects.find().toArray()
`

  } else if (orm === 'prisma') {
    files['src/effects.ts'] = `import { prisma } from './lib/prisma'

export const together = async (work: (tx: any) => Promise<void>, _id: string) => prisma.$transaction(work, { maxWait: 10_000, timeout: 10_000 })
export const record = async (tx: any, kind: string, ref: string, _id: string) => void (await tx.effect.create({ data: { kind, ref } }))
export const all = () => prisma.effect.findMany()
`
  } else {
    const [core, table, column] = DRIZZLE[database as keyof typeof DRIZZLE]
    const field = (name: string) => `${column}('${name}'${column === 'varchar' ? ', { length: 255 }' : ''}).notNull()`
    files['src/effects/schema.ts'] = `import { ${table}, ${column} } from 'drizzle-orm/${core}-core'

export const effects = ${table}('effects', { id: ${field('id')}.primaryKey(), kind: ${field('kind')}, ref: ${field('ref')} })
`
    files['src/effects/index.ts'] = `import { db } from '../db'
import { effects } from './schema'

export const together = async (work: (tx: any) => Promise<void>, _id: string) => db.transaction(work)
export const record = async (tx: any, kind: string, ref: string, _id: string) => void (await tx.insert(effects).values({ id: crypto.randomUUID(), kind, ref }))
export const all = () => db.select().from(effects)
`
  }
  if (!hasTransactions(database, orm)) {
    files['src/sedim/jobs/jobs.ts'] = files['src/sedim/jobs/jobs.ts']!.replaceAll(' await job.done(tx)', '')
    const effects = Object.keys(files).find(name => /effects(\/index)?\.ts$/.test(name))!
    files[effects] = files[effects]!
      .replace(/(=> Promise<void>, _id: string\) => )\S.*/, '$1work(null)')
      .replace('tx.insert(effects).values({ id: crypto.randomUUID(), kind, ref })', 'db.insert(effects).values({ id: kind + _id, kind, ref }).onConflictDoNothing()')
      .replace('tx.effect.create({ data: { kind, ref } })', "prisma.effect.upsert({ where: { id: kind + _id }, create: { id: kind + _id, kind, ref }, update: {} })")
  }
  return files
}
export const EFFECT_MODEL = '\nmodel Effect {\n  id   String @id @default(uuid())\n  kind String\n  ref  String\n}\n'
