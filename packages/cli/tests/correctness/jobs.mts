// What must always be true for background jobs. The numbers at the actions say how often each one is picked.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sleep } from './app.mts'
import { ok, type Rules, type World } from './world.mts'

type Kind = 'outside' | 'counted' | 'chain'
interface State {
  open: { name: string; input: string }[]
  failed: unknown[]
  effects: { kind: string; ref: string }[]
}
/** What the server confirmed, and what it was only asked for. */
const added: Record<Kind | 'order', string[]> = { outside: [], counted: [], chain: [], order: [] }
const refused: string[] = []
const asked = new Set<string>()
const startedAt = Date.now()

async function add(world: World, kind: Kind): Promise<void> {
  const ref = world.unique(kind)
  asked.add(ref)
  // sometimes the same request twice at the same moment, as after a double click
  const answers = await Promise.all((world.random() < 0.2 ? [1, 2] : [1]).map(() => world.visitor().post('/test/work', { kind, ref })))
  if (answers.some(ok)) added[kind].push(ref)
  world.note('job', { kind, ref, status: answers.map(a => a.status) })
}

export const jobs: Rules = {
  actions: {
    'work outside of the database': [4, world => add(world, 'outside')],
    'work inside of it': [6, world => add(world, 'counted')],
    'a job that adds another': [3, world => add(world, 'chain')],
    'an order with its job': [4, async world => {
      if (!world.app.hasTransactions) return
      const ref = world.unique('order')
      asked.add(ref)
      const isRefused = world.random() < 0.3
      const answer = await world.visitor().post('/test/order', { ref, isRefused })
      if (isRefused) refused.push(ref)
      else if (ok(answer)) added.order.push(ref)
      world.note('order', { ref, isRefused, status: answer.status })
    }],
  },

  async check(world) {
    let state!: State
    for (const end = Date.now() + 90_000; ; ) {
      const answer = await world.insist(() => world.visitor().get('/test/state'))
      state = answer.body as State
      if (ok(answer) && state.open.length === 0) break
      if (Date.now() > end) return world.broken('every job ends', { status: answer.status, open: state?.open?.length, first: state?.open?.[0] })
      await sleep(300)
    }
    if (state.failed.length > 0) world.broken('no job is given up while it has attempts left', state.failed[0])

    const times = new Map<string, number>()
    for (const { kind, ref } of state.effects) times.set(`${kind} ${ref}`, (times.get(`${kind} ${ref}`) ?? 0) + 1)
    for (const [effect, count] of times) if (count > 1) world.broken('work in a transaction counts once', { effect, count })

    const isDone = (ref: string) => times.has(`counted ${ref}`)
    for (const ref of added.counted) if (!isDone(ref)) world.broken('a confirmed job is not lost', ref)
    for (const ref of added.chain) if (!isDone(`after-${ref}`)) world.broken('a job that another one added is not lost', ref)
    for (const ref of added.order) if (!times.has(`order ${ref}`)) world.broken('a confirmed order is not lost', ref)
    for (const { kind, ref } of state.effects) {
      if (kind === 'order' && !isDone(ref)) world.broken('an order has its job', ref)
      if (kind === 'counted' && ref.startsWith('order') && !times.has(`order ${ref}`)) world.broken('a job has its order', ref)
      if (kind === 'counted' && !asked.has(ref.replace('after-', ''))) world.broken('nothing runs that nobody added', ref)
    }
    for (const ref of refused) if (isDone(ref) || times.has(`order ${ref}`)) world.broken('what was undone leaves no job', ref)

    const file = path.join(world.app.data, 'jobs.log')
    const outside = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
    const seen = new Set(outside)
    for (const ref of added.outside) if (!seen.has(ref)) world.broken('a confirmed job is not lost', ref)

    const minutes = state.effects.filter(e => e.kind === 'minute').map(e => e.ref)
    if (Date.now() - startedAt > 125_000 && minutes.length === 0) world.broken('a schedule runs', minutes)
    console.log(`jobs: ${state.effects.length} in the database, ${outside.length} outside of it, ${outside.length - seen.size} of those repeated, ${minutes.length} scheduled`)
  },
}
