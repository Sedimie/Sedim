// src/sedim/jobs/engine.ts
// Keeps jobs in your database and runs them. A job is only gone from the list once it is done.

import { createHash, randomUUID } from 'node:crypto'
import { nextTime } from './cron.js'
import type { Job, JobsDb } from './types.js'

const SECOND = 1000
const DAY = 86_400 * SECOND
const MAX_INPUT = 100_000

export interface RunningJob {
  /** The same in every attempt, so give it to services that take an idempotency key. */
  id: string
  /** 1 for the first try. */
  attempt: number
  /** Aborted when the job takes too long, or when another server has taken it over. */
  signal: AbortSignal
  /**
   * Marks the job as done inside your own transaction, so your changes and the end of the job are stored together,
   * or neither is. Make it the last step. It throws if another server has the job, and your changes are undone.
   */
  done(tx: object): Promise<void>
}

export interface Definition<Input = never> {
  /** Throw to try again later. */
  run(input: Input, job: RunningJob): Promise<unknown> | unknown
  /** How often to try. Default 8, which takes about 10 hours. */
  attempts?: number
  /** Default 10 minutes. */
  timeoutMs?: number
  /** Runs by itself: minute, hour, day, month, weekday. `run` gets `{ at }`, the time it was due. */
  cron?: string
  /** For `cron`, such as 'Europe/Berlin'. Default UTC. */
  timeZone?: string
}
// biome-ignore lint/suspicious/noExplicitAny: every job has its own input
export type Definitions = Record<string, Definition<any>>
type InputOf<D> = D extends { run(input: infer Input, ...rest: never[]): unknown } ? Input : never

export interface JobSettings {
  /** How many jobs one server runs at the same moment. Default 10. */
  atOnce?: number
  /** How often each server looks for jobs that others added, or that are due. Default 1000. */
  pollMs?: number
  /** A job of a server that stopped starts again after this time. Default 60000. */
  leaseMs?: number
  /** Default 7. Until then the same `key` adds nothing. */
  keepDoneDays?: number
  /** Default 30. */
  keepFailedDays?: number
}

export interface JobsConfig<D extends Definitions> extends JobSettings {
  definitions: D
  client: object
  connect(client: object): JobsDb
  /** For hosts without a server that keeps running: start with the work right after `add`. */
  serverless?: boolean
}

export interface AddOptions {
  /** Not before this time. */
  at?: Date
  /** The same key adds the job once, also when a request comes twice. */
  key?: string
  /** Your transaction: the job exists only if your other changes do. */
  tx?: object
}

/** What runs in this process. Bundlers can load this file more than once. */
const shared = globalThis as { sedimJobs?: { wake(): void; stop(): Promise<void> } }

/** Vercel freezes a function once it has answered. This asks it to wait for work that is still going on. */
function keepAlive(work: Promise<unknown>): void {
  type Vercel = { get?(): { waitUntil?(work: Promise<unknown>): void } | undefined }
  const vercel = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as Vercel | undefined
  vercel?.get?.()?.waitUntil?.(work)
}

const idOf = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const report = (what: string, err: unknown) => console.error(`[sedim/jobs] ${what}:`, err)
/** 10 seconds, 40, 3 minutes, 11, 43, 3 hours, then every 6. A little random, so that jobs do not all come back at once. */
const waitAfter = (tries: number) => Math.min(10 * SECOND * 4 ** (tries - 1), DAY / 4) * (0.8 + Math.random() * 0.4)

export function createJobs<const D extends Definitions>(config: JobsConfig<D>) {
  const { definitions, client, connect, serverless, atOnce = 10, pollMs = SECOND, leaseMs = 60 * SECOND, keepDoneDays = 7, keepFailedDays = 30 } = config
  const db = connect(client)
  const names = Object.keys(definitions)
  const attemptsOf = (name: string) => definitions[name]?.attempts ?? 8
  const running = new Set<Promise<void>>()

  /** The one row of a job that runs by itself. It moves on to its next time instead of ending. */
  function schedule(name: string) {
    const { cron, timeZone = 'UTC' } = definitions[name]!
    if (!cron) return null
    const runAt = nextTime(cron, timeZone, new Date())
    return { id: idOf('cron', name), runAt, input: JSON.stringify({ at: runAt, cron, timeZone }) }
  }
  // a mistake in a schedule shows up when the app starts
  for (const name of names) schedule(name)

  let isPlanned = false
  async function planSchedules(): Promise<void> {
    if (isPlanned) return
    let isUpToDate = true
    for (const name of names) {
      const next = schedule(name)
      if (!next) continue
      await db.add({ ...next, name, state: 'waiting', attempts: 0, maxAttempts: attemptsOf(name), error: null, createdAt: new Date(), endedAt: null })
      const known = await db.find(next.id)
      const planOf = (input: string) => JSON.stringify({ ...JSON.parse(input), at: 0 })
      const isOpen = known?.state === 'waiting' || known?.state === 'running'
      if (!known || (isOpen && planOf(known.input) === planOf(next.input))) continue
      // changed, or put back after it was removed. One that runs now is changed when it is done
      const change = { ...next, state: 'waiting' as const, maxAttempts: known.attempts + attemptsOf(name), error: null, endedAt: null }
      if (!(await db.change(known, change, { states: ['waiting', 'done', 'failed'] }))) isUpToDate = false
    }
    isPlanned = isUpToDate
  }

  /** What to store when a job has ended, well or not. */
  function ending(job: Job, failure?: unknown): Partial<Job> {
    const error = failure === undefined ? null : String((failure as Error)?.message ?? failure).replaceAll('\0', '').slice(0, 2000)
    const all = attemptsOf(job.name)
    const next = job.id === idOf('cron', job.name) ? schedule(job.name) : null
    if (error !== null && job.attempts < job.maxAttempts) {
      const runAt = new Date(Date.now() + waitAfter(Math.max(1, all - (job.maxAttempts - job.attempts))))
      // a schedule does not wait longer than until its next time
      if (!next || runAt < next.runAt) return { state: 'waiting', runAt, error }
    }
    if (next) return { state: 'waiting', runAt: next.runAt, input: next.input, maxAttempts: job.attempts + all, error }
    return { state: error === null ? 'done' : 'failed', error, endedAt: new Date() }
  }

  async function run(job: Job): Promise<void> {
    const { run, timeoutMs = 600 * SECOND } = definitions[job.name]!
    const abort = new AbortController()
    let mineUntil = job.runAt.getTime()
    // a clock of its own, because a query can also hang without an error
    const expire = () => setTimeout(() => abort.abort(new Error('The database did not answer, so another server may have this job')), mineUntil - Date.now())
    let expiry = expire()
    let isOver = false
    const beat = setInterval(async () => {
      const runAt = new Date(Date.now() + leaseMs)
      try {
        const isMine = await db.change(job, { runAt }, { states: ['running'] })
        if (isOver) return
        if (!isMine) return abort.abort(new Error('Another server has taken over this job'))
        mineUntil = runAt.getTime()
        clearTimeout(expiry)
        expiry = expire()
      } catch {
        // tried again until the time is up
      }
    }, leaseMs / 3)
    const timer = setTimeout(() => abort.abort(new Error(`It took longer than ${timeoutMs / SECOND} seconds`)), timeoutMs)

    let end: Partial<Job>
    try {
      const work = (async () =>
        run(JSON.parse(job.input) as never, {
          id: job.id,
          attempt: job.attempts,
          signal: abort.signal,
          done: async tx => {
            if (!(await connect(tx).change(job, ending(job), { states: ['running'] }))) throw new Error('Another server has taken over this job')
          },
        }))()
      await Promise.race([work, new Promise((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason)))])
      end = ending(job)
    } catch (err) {
      end = ending(job, err ?? 'Failed')
      report(`${job.name} ${job.id}, attempt ${job.attempts} of ${job.maxAttempts}`, err)
    } finally {
      isOver = true
      clearInterval(beat)
      clearTimeout(expiry)
      clearTimeout(timer)
    }
    // the work is done, so a database that is away for a moment must not make it run again
    for (;;) {
      try {
        // changes nothing after `done`, or if another server has it
        await db.change(job, end, { states: ['running'] })
        return
      } catch (err) {
        if (Date.now() > mineUntil) throw err
        await new Promise(resolve => setTimeout(resolve, 200))
      }
    }
  }

  /** Takes jobs that are due, as many as there is room for. False if there is nothing left to take. */
  async function take(): Promise<boolean> {
    const free = atOnce - running.size
    if (free <= 0) return false
    const now = new Date()
    const due = await db.due(names, now, free * 2)
    // several servers see the same list, and should not all want the first ones
    for (const job of due.sort(() => Math.random() - 0.5).slice(0, free)) {
      const when = { states: ['waiting' as const, 'running' as const], dueBefore: now }
      if (job.state === 'running' && job.attempts >= job.maxAttempts) {
        const lost = new Error('The server stopped while it ran')
        if (await db.change(job, ending(job, lost), when)) report(`${job.name} ${job.id}, the last attempt`, lost)
        continue
      }
      const mine: Job = { ...job, state: 'running', attempts: job.attempts + 1, runAt: new Date(Date.now() + leaseMs) }
      if (!(await db.change(job, { state: mine.state, attempts: mine.attempts, runAt: mine.runAt }, when))) continue
      const work = run(mine)
        .catch(err => report(`${job.name} ${job.id} is done, but that could not be stored`, err))
        .finally(() => {
          running.delete(work)
          wake()
        })
      running.add(work)
    }
    return due.length > 0
  }

  let wake = () => {}
  const pause = (ms: number) =>
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })

  let cleanedAt = 0
  async function clean(): Promise<void> {
    if (Date.now() - cleanedAt < DAY / 24) return
    cleanedAt = Date.now()
    await db.removeEnded('done', new Date(Date.now() - keepDoneDays * DAY))
    await db.removeEnded('failed', new Date(Date.now() - keepFailedDays * DAY))
  }

  /** Set while this process takes jobs. */
  let taking: Promise<void> | undefined
  /** Until `isOver`, or until nothing is left if there is an end to it. Then waits for the jobs that run. */
  async function work(isOver: () => boolean, stopsWhenEmpty: boolean): Promise<void> {
    taking ??= (async () => {
      while (!isOver()) {
        let more = false
        // set before looking, so a job that is added meanwhile is not missed
        const rest = pause(pollMs)
        try {
          await planSchedules()
          more = await take()
          await clean()
        } catch (err) {
          report('the database did not answer, trying again', err)
        }
        if (stopsWhenEmpty && !more && running.size === 0) break
        if (more && running.size < atOnce) wake()
        await rest
      }
    })().finally(() => {
      wake()
      taking = undefined
    })
    await taking
    await Promise.all(running)
  }

  let isStarted = false
  /** Runs what is due, then returns. Takes nothing new after `forMs`. */
  async function runDue({ forMs = 30 * SECOND } = {}): Promise<void> {
    wake()
    if (isStarted) return
    // one that is about to end may have looked too early, so look once more after it
    await taking
    const end = Date.now() + forMs
    await work(() => Date.now() > end, true)
  }

  /** Starts with a job right away. In a transaction nobody sees it before that is stored. */
  function runSoon(id: string, isInTransaction = false): void {
    wake()
    shared.sedimJobs?.wake()
    if (!serverless) return
    const look = async () => {
      for (let i = 0; isInTransaction && i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 500))
        if (await db.find(id)) break
      }
      await runDue()
    }
    keepAlive(look().catch(err => report('the timer has to start the job', err)))
  }

  return {
    /** Stores a job. Once this returns, the job will run, also if every server stops now. Returns its id. */
    async add<Name extends keyof D & string>(name: Name, input: InputOf<D[Name]>, { at, key, tx }: AddOptions = {}): Promise<string> {
      if (!definitions[name]) throw new Error(`There is no job "${name}"`)
      const text = JSON.stringify(input ?? null)
      if (text.length > MAX_INPUT) throw new Error(`The input of "${name}" is too big. Store it, and give the job its id`)
      const id = key === undefined ? randomUUID() : idOf('key', name, key)
      const now = new Date()
      await (tx ? connect(tx) : db).add({ id, name, input: text, state: 'waiting', runAt: at ?? now, attempts: 0, maxAttempts: attemptsOf(name), error: null, createdAt: now, endedAt: null })
      runSoon(id, !!tx)
      return id
    },
    find: db.find,
    /** The jobs that were given up, or those in another state, the newest first. */
    list: (state: Job['state'] = 'failed', limit = 100) => db.list(state, limit),
    /** Gives a failed job all its attempts again. False if it has not failed. */
    async retry(id: string): Promise<boolean> {
      const job = await db.find(id)
      if (!job) return false
      const isBack = await db.change(job, { state: 'waiting', runAt: new Date(), maxAttempts: job.attempts + attemptsOf(job.name), endedAt: null }, { states: ['failed'] })
      if (isBack) runSoon(id)
      return isBack
    },
    /** Takes back a job that is not running. False if it runs or has ended. A schedule ends when you remove its `cron`. */
    async cancel(id: string): Promise<boolean> {
      const job = await db.find(id)
      return !!job && id !== idOf('cron', job.name) && db.change(job, { state: 'failed', error: 'Cancelled', endedAt: new Date() }, { states: ['waiting'] })
    },
    /** Runs jobs in this process from now on. */
    start(): void {
      if (isStarted) return
      isStarted = true
      // a development server loads the file again after a change
      void shared.sedimJobs?.stop()
      let isOver = false
      const loop = (async () => {
        await taking // the last one may still be ending
        await work(() => isOver, false)
      })()
      shared.sedimJobs = {
        wake: () => wake(),
        stop: () => {
          isOver = true
          isStarted = false
          wake()
          return loop
        },
      }
    },
    /** Takes no new jobs, and waits for those that run. */
    stop: async (): Promise<void> => shared.sedimJobs?.stop(),
    runDue,
  }
}
