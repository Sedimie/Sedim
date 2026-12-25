import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Definitions, createJobs, type JobSettings } from '../engine'
import type { JobsDb } from '../types'
import { makeDb, sleep } from './setup'

vi.spyOn(console, 'error').mockImplementation(() => {})

describe.each(['sqlite', 'postgres'] as const)('jobs on %s', dialect => {
  let stop = async () => {}
  afterEach(async () => {
    await stop()
    vi.useRealTimers()
  })
  async function setUp() {
    const { client, connect } = await makeDb(dialect)
    const db = connect(client)
    const server = <const D extends Definitions>(definitions: D, settings: JobSettings = {}) => createJobs({ definitions, client, connect, ...settings })
    /** As if its time had come. */
    const makeDue = async (id: string) => {
      const job = (await db.find(id))!
      await db.change(job, { runAt: new Date(Date.now() - 1000) }, { states: ['waiting', 'running'] })
    }
    return { client, db, server, makeDue }
  }

  it('runs each job once on several servers', async () => {
    const { server } = await setUp()
    const seen: number[] = []
    const definitions = { count: { run: async (n: number) => { seen.push(n); await sleep(1) } } }
    const servers = [1, 2, 3].map(() => server(definitions, { atOnce: 4 }))
    await Promise.all(Array.from({ length: 60 }, (_, n) => servers[n % 3]!.add('count', n)))
    await Promise.all(servers.map(s => s.runDue()))
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, n) => n))
  })

  it('adds a key once', async () => {
    const { server, db } = await setUp()
    const jobs = server({ a: { run: () => {} }, b: { run: () => {} } })
    const ids = await Promise.all([1, 2, 3].map(() => jobs.add('a', null, { key: 'k' })))
    expect(new Set(ids).size).toBe(1)
    await jobs.runDue()
    await jobs.add('a', null, { key: 'k' })
    expect((await db.find(ids[0]!))?.state).toBe('done')
    expect(await jobs.add('b', null, { key: 'k' })).not.toBe(ids[0])
  })

  it('tries again later, gives up, and can be asked to try once more', async () => {
    const { server, makeDue } = await setUp()
    const attempts: number[] = []
    const jobs = server({ bad: { attempts: 2, run: (_: null, job) => { attempts.push(job.attempt); throw new Error('no') } } })
    const id = await jobs.add('bad', null)
    await jobs.runDue()
    const wait = (await jobs.find(id))!.runAt.getTime() - Date.now()
    expect(wait).toBeGreaterThan(6000)
    expect(wait).toBeLessThan(13_000)
    await jobs.runDue()
    expect(attempts).toEqual([1])
    await makeDue(id)
    await jobs.runDue()
    expect(await jobs.find(id)).toMatchObject({ state: 'failed', error: 'no' })
    expect(await jobs.retry(id)).toBe(true)
    expect(await jobs.retry(id)).toBe(false)
    await jobs.runDue()
    expect(attempts).toEqual([1, 2, 3])
    expect((await jobs.find(id))?.state).toBe('waiting')
  })

  it('takes over from a server that stopped, which can then change nothing', async () => {
    const { server, db, makeDue, client } = await setUp()
    let release = () => {}
    let undone: unknown
    const first = server({ slow: { run: async (_: null, job) => {
      await new Promise<void>(resolve => (release = resolve))
      undone = await job.done(client).catch(err => err)
    } } })
    const id = await first.add('slow', null)
    const running = first.runDue()
    await vi.waitFor(async () => expect((await db.find(id))?.state).toBe('running'))
    await makeDue(id)
    let runs = 0
    await server({ slow: { run: () => void runs++ } }).runDue()
    release()
    await running
    expect(runs).toBe(1)
    expect(undone).toBeInstanceOf(Error)
    expect(await db.find(id)).toMatchObject({ state: 'done', attempts: 2 })
  })

  it('gives up a job that ends the server each time', async () => {
    const { server, db, makeDue } = await setUp()
    const jobs = server({ poison: { attempts: 1, run: () => expect.fail('must not run') } })
    const id = await jobs.add('poison', null)
    await db.change((await db.find(id))!, { state: 'running', attempts: 1 }, { states: ['waiting'] })
    await makeDue(id).catch(() => {})
    const job = (await db.find(id))!
    await db.change(job, { runAt: new Date(0) }, { states: ['running'] })
    await jobs.runDue()
    expect(await db.find(id)).toMatchObject({ state: 'failed', error: 'The server stopped while it ran' })
  })

  it('stops waiting for a job that takes too long, and keeps a long one alive', async () => {
    const { server } = await setUp()
    let aborted = false
    const jobs = server({
      stuck: { timeoutMs: 50, run: (_: null, job) => new Promise(() => job.signal.addEventListener('abort', () => (aborted = true))) },
      long: { run: () => sleep(400) },
    }, { leaseMs: 90 })
    const [stuck, long] = [await jobs.add('stuck', null), await jobs.add('long', null)]
    await Promise.all([jobs.runDue(), sleep(150).then(() => server({ long: { run: () => expect.fail('taken over') } }).runDue())])
    expect(aborted).toBe(true)
    expect((await jobs.find(stuck))?.error).toContain('longer than')
    expect(await jobs.find(long)).toMatchObject({ state: 'done', attempts: 1 })
  })

  it('stores the end of a job although the database is away for a moment', async () => {
    const { client, connect } = await makeDb(dialect)
    let isAway = false
    const flaky = (c: object): JobsDb => {
      const db = connect(c)
      return { ...db, change: async (...input) => { if (isAway) throw new Error('away'); return db.change(...input) } }
    }
    let runs = 0
    const jobs = createJobs({ client, connect: flaky, definitions: { work: { run: () => { runs++; isAway = true; setTimeout(() => (isAway = false), 300) } } } })
    const id = await jobs.add('work', null)
    await jobs.runDue()
    expect(runs).toBe(1)
    expect((await jobs.find(id))?.state).toBe('done')
  })

  it('keeps a schedule in one row that moves on, also after a failure', async () => {
    const { server, db, makeDue } = await setUp()
    const seen: string[] = []
    let isBroken = false
    const definitions = { tick: { cron: '0 * * * *', attempts: 1, run: ({ at }: { at: string }) => { if (isBroken) throw new Error('no'); seen.push(at) } } }
    const [a, b] = [server(definitions), server(definitions)]
    await Promise.all([a.runDue(), b.runDue()])
    expect(seen).toEqual([]) // not at the start
    const [row, ...others] = await db.list('waiting', 10)
    expect(others).toEqual([])
    const at = row!.runAt
    expect(at.getUTCMinutes()).toBe(0)
    await makeDue(row!.id)
    await Promise.all([a.runDue(), b.runDue()])
    expect(seen).toEqual([at.toISOString()])
    isBroken = true
    await makeDue(row!.id)
    await a.runDue()
    expect(await db.find(row!.id)).toMatchObject({ state: 'waiting', error: 'no', runAt: at })
    expect(await a.cancel(row!.id)).toBe(false)
    // a changed schedule counts from the next start
    await server({ tick: { ...definitions.tick, cron: '30 * * * *' } }).runDue()
    expect((await db.find(row!.id))?.runAt.getUTCMinutes()).toBe(30)
  })

  it('brings back a schedule that was removed, and does not wait past its next time', async () => {
    const { server, db, makeDue } = await setUp()
    const run = () => { throw new Error('no') }
    await server({ tick: { cron: '* * * * *', run } }).runDue()
    const { id } = (await db.list('waiting', 1))[0]!
    await db.change((await db.find(id))!, { attempts: 6, maxAttempts: 8 }, { states: ['waiting'] })
    await makeDue(id)
    await server({ tick: { cron: '* * * * *', run } }).runDue()
    expect((await db.find(id))!.runAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000)
    await db.change((await db.find(id))!, { state: 'done', endedAt: new Date() }, { states: ['waiting'] })
    await server({ tick: { cron: '* * * * *', run } }).runDue()
    expect(await db.find(id)).toMatchObject({ state: 'waiting', endedAt: null })
  })

  it('aborts a job when the database hangs without an error', async () => {
    const { client, connect } = await makeDb(dialect)
    let isHanging = false
    const hangs = (c: object): JobsDb => {
      const db = connect(c)
      return { ...db, change: (...input) => (isHanging ? new Promise(() => {}) : db.change(...input)) }
    }
    let reason: unknown
    const jobs = createJobs({ client, connect: hangs, leaseMs: 150, definitions: { a: { run: (_: null, job) => {
      isHanging = true
      return new Promise(() => job.signal.addEventListener('abort', () => (reason = job.signal.reason)))
    } } } })
    await jobs.add('a', null)
    void jobs.runDue()
    await vi.waitFor(() => expect(String(reason)).toContain('did not answer'))
  })

  it('takes jobs that are added while a serverless run is ending', async () => {
    const { client, connect } = await makeDb(dialect)
    const seen: number[] = []
    const waits: Promise<unknown>[] = []
    const key = Symbol.for('@vercel/request-context')
    Object.assign(globalThis, { [key]: { get: () => ({ waitUntil: (work: Promise<unknown>) => waits.push(work) }) } })
    try {
      const jobs = createJobs({ client, connect, serverless: true, definitions: { a: { run: (n: number) => void seen.push(n) } } })
      for (let n = 0; n < 40; n++) {
        void jobs.add('a', n)
        await sleep(n % 5)
      }
      await sleep(50)
      await Promise.all(waits)
      expect(seen).toHaveLength(40)
    } finally {
      Object.assign(globalThis, { [key]: undefined })
    }
  })

  it('starts again while the last run is still ending', async () => {
    const { server } = await setUp()
    const jobs = server({ slow: { run: () => sleep(200) }, a: { run: () => {} } })
    jobs.start()
    stop = jobs.stop
    const slow = await jobs.add('slow', null)
    await vi.waitFor(async () => expect((await jobs.find(slow))?.state).toBe('running'))
    void jobs.stop()
    jobs.start()
    const id = await jobs.add('a', null)
    await vi.waitFor(async () => expect((await jobs.find(id))?.state).toBe('done'))
  })

  it('leaves jobs it does not know to newer servers', async () => {
    const { server } = await setUp()
    const id = await server({ later: { run: () => {} } }).add('later', null)
    const old = server({ other: { run: () => {} } })
    await old.runDue()
    expect((await old.find(id))?.state).toBe('waiting')
  })

  it('removes old jobs, and keeps failed ones longer', async () => {
    const { server, db } = await setUp()
    const jobs = server({ a: { run: () => {} } })
    const week = new Date(Date.now() - 8 * 86_400_000)
    for (const [id, state] of [['1', 'done'], ['2', 'failed']] as const)
      await db.add({ id, name: 'a', input: 'null', state, runAt: week, attempts: 1, maxAttempts: 1, error: null, createdAt: week, endedAt: week })
    await jobs.runDue()
    expect(await db.find('1')).toBeNull()
    expect(await db.find('2')).not.toBeNull()
  })

  it('starts at once when a job is added, and stop waits for it', async () => {
    const { server } = await setUp()
    let isDone = false
    const jobs = server({ a: { run: async () => { await sleep(50); isDone = true } } }, { pollMs: 60_000 })
    jobs.start()
    stop = jobs.stop
    await sleep(50)
    const id = await jobs.add('a', null)
    await vi.waitFor(async () => expect((await jobs.find(id))?.state).toBe('running'))
    await jobs.stop()
    expect(isDone).toBe(true)
    jobs.start()
    const again = await jobs.add('a', null)
    await vi.waitFor(async () => expect((await jobs.find(again))?.state).toBe('done'))
  })

  if (dialect === 'postgres')
    it('ends together with the changes of a transaction', async () => {
      const { server, client, db } = await setUp()
      const { transaction } = client as { transaction(work: (tx: object) => Promise<void>): Promise<void> }
      const inTx = transaction.bind(client)
      const jobs = server({ a: { attempts: 1, run: (_: null, job) => inTx(async tx => { await jobs2.add('b', null, { tx, key: 'x' }); await job.done(tx); throw new Error('undo') }) }, b: { run: () => {} } })
      const jobs2 = server({ b: { run: () => {} } })
      const id = await jobs.add('a', null)
      await jobs.runDue()
      expect(await db.find(id)).toMatchObject({ state: 'failed', error: 'undo' })
      expect(await db.list('waiting', 10)).toEqual([])
      expect(await db.list('done', 10)).toEqual([])
    })
})

it('refuses unknown jobs, big inputs and wrong schedules', async () => {
  const { client, connect } = await makeDb('sqlite')
  const jobs = createJobs({ client, connect, definitions: { a: { run: (_: string) => {} } } })
  await expect(jobs.add('b' as 'a', '')).rejects.toThrow('no job')
  await expect(jobs.add('a', 'x'.repeat(100_001))).rejects.toThrow('too big')
  expect(() => createJobs({ client, connect, definitions: { a: { cron: 'daily', run: () => {} } } })).toThrow('not a schedule')
})
