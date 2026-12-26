// Correctness tests: random actions on a real, installed app while servers crash and connections break.
// At the end the rules of every module have to hold. See README.md.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { type Database, install, type Orm, sleep, start } from './app.mts'
import { auth } from './auth.mts'
import { chat } from './chat.mts'
import { jobs } from './jobs.mts'
import { notifications } from './notifications.mts'
import { payments } from './payments.mts'
import { uploads } from './uploads.mts'
import { type Rules, World } from './world.mts'

const ALL: Record<string, Rules> = { auth, chat, jobs, notifications, uploads, payments }

const { values } = parseArgs({
  options: {
    db: { type: 'string', default: 'sqlite' },
    orm: { type: 'string' },
    modules: { type: 'string', default: Object.keys(ALL).join(',') },
    seconds: { type: 'string', default: '20' },
    seed: { type: 'string', default: String(Date.now() % 1_000_000) },
    workers: { type: 'string', default: '12' },
    app: { type: 'string' },
  },
})
const database = values.db as Database
const orm = (values.orm ?? (database === 'mongodb' ? 'none' : 'drizzle')) as Orm
const modules = values.modules.split(',')
const seed = Number(values.seed)

/** mulberry32: the same seed gives the same numbers. */
function numbers(state: number) {
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const random = numbers(seed)

const dir = path.resolve(values.app ?? mkdtempSync(path.join(tmpdir(), 'sedim-correctness-')))
mkdirSync(dir, { recursive: true })
if (readdirSync(dir).length === 0) install(dir, database, orm, modules)
const app = await start(dir, database, orm, random)
const world = new World(app, random, modules)
console.log(`${modules.join(' + ')} on ${database} with ${orm}, seed ${seed}, ${values.seconds} seconds, app in ${dir}`)

const done: Record<string, number> = {}
const faults = { crashes: 0, cuts: 0 }
try {
  for (let i = 0; i < 6; i++) world.cast.push(await world.newPerson())
  for (const name of modules) await ALL[name]!.setup?.(world)

  const deck = modules.flatMap(name => Object.entries(ALL[name]!.actions).flatMap(([action, [often, act]]) => Array(often).fill({ name: `${name}: ${action}`, act }))) as {
    name: string
    act: (world: World) => Promise<void>
  }[]
  const end = Date.now() + Number(values.seconds) * 1000
  world.calm = false
  const worker = async () => {
    while (Date.now() < end) {
      const { name, act } = world.pick(deck)
      await act(world)
      done[name] = (done[name] ?? 0) + 1
    }
  }
  const breaker = async () => {
    while (Date.now() < end) {
      await sleep(200 + random() * 1200)
      if (app.cut && random() < 0.4) {
        app.cut()
        faults.cuts++
      } else {
        world.note('crash', {})
        await app.crashOne()
        faults.crashes++
      }
    }
  }
  await Promise.all([breaker(), ...Array.from({ length: Number(values.workers) }, worker)])

  world.calm = true
  await app.restartAll()
  for (const name of modules) await ALL[name]!.check(world)
  if (app.crashes.length > 0) world.broken('the app never ends by itself', app.crashes[0])
} finally {
  await app.stop()
}

console.log(done, faults)
writeFileSync(path.join(dir, 'history.log'), world.history.join('\n'))
writeFileSync(path.join(dir, 'server.log'), app.log())
for (const problem of world.problems.slice(0, 40)) console.log(`BROKEN  ${problem.slice(0, 1200)}`)
console.log(world.problems.length === 0 ? 'All rules hold.' : `${world.problems.length} broken. Run again with --seed ${seed}. What happened: ${dir}/history.log`)
// an app is 140 MB, so only one with a broken rule stays
if (!values.app && world.problems.length === 0) rmSync(dir, { recursive: true, force: true })
process.exit(world.problems.length === 0 ? 0 : 1)
