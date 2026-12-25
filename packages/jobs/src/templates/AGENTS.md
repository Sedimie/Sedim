# Background jobs: guide for people and AI agents

Jobs are kept in the table `background_jobs` of your own database, so a crash or a deploy loses none. **Write your jobs in `jobs.ts`, the only file here you need to change.** This page states everything the module does, so there is no need to open the other files.

Work in this order: write the job in `jobs.ts`, call `jobs.add` where the work comes up, then run the check (`npx tsx --test {{SRC_DIR}}/sedim/jobs/check.ts`).

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the table. Create it with `npx drizzle-kit push`, or migrate.
// #endif
// #if mongodb
1. The collection (`background_jobs`) and its indexes are made when they are needed.
// #endif
// #if prisma
1. `sedim add` put the model into your Prisma schema. Create the table with `npx prisma migrate dev`.
// #endif
// #if always-on
// #if nextjs
2. `src/instrumentation.ts` starts the jobs together with your app. Next.js 14 needs `experimental: { instrumentationHook: true }`. Restart `next dev` if a changed job does not take effect.
// #endif
// #if express | hono | fastify
2. `jobs.start()` in your entry file runs them inside your app.
// #endif
3. For heavy work, run them in a process of their own: remove `jobs.start()` from the app, and start a file with `import { jobs } from './sedim/jobs'` and `jobs.start()`.
4. For a clean end on deploys, call `await jobs.stop()` on SIGTERM before the process exits: it waits for what is running. Without it nothing is lost either, but a job that was cut off starts again after a minute.
// #endif
// #if serverless
2. Jobs start right after `jobs.add` on Vercel, and with `tx` within a second after your transaction, if that takes less than 5 seconds. Retries, schedules and `at` need a timer that calls `GET /api/jobs/run` every minute. On Vercel, add to `vercel.json`: `{ "crons": [{ "path": "/api/jobs/run", "schedule": "* * * * *" }] }`. Vercel sends `CRON_SECRET` along by itself, set it in the project settings. Its free plan calls only once a day. Any other timer works too, with the header `Authorization: Bearer <CRON_SECRET>`.
3. One call takes jobs for 30 seconds and then waits for those that run. A job has to end within `maxDuration` in the route, or it is cut off and tried again.
// #endif

## Write and add a job

```ts
// jobs.ts
export const appJobs = {
  'send-report': {
    attempts: 5, // default 8, over about 10 hours
    timeoutMs: 60_000, // default 10 minutes
    run: async ({ userId }: { userId: string }, job) => {
      await sendReport(userId, { idempotencyKey: job.id, signal: job.signal })
    },
  },
  'clean-up': { cron: '0 3 * * *', timeZone: 'Europe/Berlin', run: async ({ at }: { at: string }) => { await cleanUp(at) } },
} satisfies Definitions
```

```ts
import { jobs } from './sedim/jobs'

await jobs.add('send-report', { userId }) // await it: only then is the job safe
await jobs.add('send-report', { userId }, { at: new Date(Date.now() + 3_600_000) }) // in an hour
await jobs.add('handle-payment', { eventId }, { key: eventId }) // the same key adds it once, for 7 days after it is done, or 30 if it failed
```

- The input is stored as JSON, up to 100,000 characters: give ids, not whole records, and no secrets.
- Write `run` with braces (`async () => { ... }`) if it calls `jobs.add` itself. A job without input is added with `null`.
- Jobs run side by side, in no fixed order. A job that needs another to be finished should be added by that one.

## Never twice

A job is never lost, but it can start twice: if the server stops after the work and before that is stored, nobody can tell. Make the work safe to repeat, in one of these ways:

// #if drizzle
// #if postgres | mysql
- **Changes in your own database:** finish the job in the same transaction. Then both are stored or neither is, so it counts exactly once.
  ```ts
  run: async ({ orderId }: { orderId: string }, job) => {
    await db.transaction(async tx => {
      await tx.update(stock).set({ left: sql`${stock.left} - 1` }).where(eq(stock.id, orderId))
      await job.done(tx) // last. It throws if another server has the job, which undoes the rest
    })
  }
  ```
  The same goes for adding: `await jobs.add('ship', { orderId }, { tx })` exists only if your other changes in `tx` do. Drivers without transactions, such as Neon over HTTP, cannot do this.
// #endif
// #if postgres
  If you wrote the `pg` pool yourself, add `pool.on('error', console.error)` and `pool.on('connect', client => client.on('error', () => {}))`. Without them, a connection lost in the middle of a transaction ends the whole app.
// #endif
// #endif
// #if prisma
// #if postgres | mysql
- **Changes in your own database:** finish the job in the same transaction. Then both are stored or neither is, so it counts exactly once.
  ```ts
  run: async ({ orderId }: { orderId: string }, job) => {
    await prisma.$transaction(async tx => {
      await tx.stock.update({ where: { id: orderId }, data: { left: { decrement: 1 } } })
      await job.done(tx) // last. It throws if another server has the job, which undoes the rest
    })
  }
  ```
  The same goes for adding: `await jobs.add('ship', { orderId }, { tx })` exists only if your other changes in `tx` do.
// #endif
// #endif
// #if sqlite
- **Changes in your own database:** keep `job.id` in a unique column of the row you add, and ignore the conflict when it is there. If one job changes several rows, change them in one step (`db.batch([...])` with Drizzle on libSQL, `prisma.$transaction([...])` with Prisma) together with a row that has `job.id` as its key, so a second try fails as a whole.
- `tx` and `job.done` are not for SQLite: a transaction that stays open while other code runs locks the whole file, and with libSQL the lock can stay until the app restarts. Avoid `db.transaction(async ...)` there in your own code too.
// #endif
// #if mongodb
- **Changes in your own database:** store `job.id` in the document you change, in the same update, and skip it if it is there. `tx` and `job.done` are not for MongoDB.
// #endif
- **Calls to other services:** pass `job.id` as their idempotency key. It is the same in every attempt.

## When it goes wrong

- A job that throws is tried again after about 10 seconds, 40 seconds, 3, 11 and 43 minutes, 3 hours, then every 6 hours. After its last attempt it is `failed`, and kept for 30 days. Every failure is logged with `[sedim/jobs]`.
- `jobs.list('failed')` shows them with their `error`, `jobs.retry(id)` gives one all its attempts again. `jobs.find(id)` shows one job, `jobs.cancel(id)` takes one back before it runs. There are no routes for this: put them behind your own admin check.
- A schedule runs once per time it is due, however many servers there are. Times missed while everything was off are made up for once. It never overlaps itself: a run that takes too long makes it skip. After a failure it is tried again until its next time comes, with the error in the log only.
- Around clock changes, times between 1 and 3 at night can be skipped for a day in time zones that have them. Pick another hour, or UTC.
- A job whose name is not in `jobs.ts` waits until it is there. So during a deploy, old servers leave new jobs alone.

`settings` in `jobs.ts`: `{ atOnce: 10, pollMs: 1000, leaseMs: 60_000, keepDoneDays: 7, keepFailedDays: 30 }` are the defaults. `atOnce` is per server.

With Sedim auth installed, its emails are jobs too (`auth.email`, five attempts, stored encrypted).
