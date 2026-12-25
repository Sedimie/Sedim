---
title: Background jobs API
description: Queue, retries, schedules and guarantees of the jobs module.
slug: jobs/api
---

Work that should not make people wait, that has to be tried again when it fails, or that runs at a certain time. Jobs are kept in one table, `background_jobs`, in the database you have. There is no Redis and no other service to run.

```bash
sedim add jobs
```

It works with Next.js, Express, Hono and Fastify, in TypeScript, with Drizzle or Prisma, on Postgres, MySQL or SQLite, and with MongoDB. It needs no other module. The code lands in `src/sedim/jobs` and is yours. The guide next to it, `AGENTS.md`, has the recipes for your stack.

```ts
// src/sedim/jobs/jobs.ts
export const appJobs = {
  'send-report': { run: async ({ userId }: { userId: string }, job) => { await sendReport(userId, job.id) } },
  'clean-up': { cron: '0 3 * * *', timeZone: 'Europe/Berlin', run: async () => { await cleanUp() } },
} satisfies Definitions

// anywhere on the server
await jobs.add('send-report', { userId })
```

## Functions

| Call | Result |
| --- | --- |
| `jobs.add(name, input, { at?, key?, tx? })` | Stores the job and returns its id. `at` is the earliest time, the same `key` adds it once, `tx` is your transaction |
| `jobs.find(id)`, `jobs.list(state?, limit?)` | One job, or the newest in a state. Without a state, those that failed |
| `jobs.retry(id)`, `jobs.cancel(id)` | Gives a failed job its attempts again, or takes back one that waits |
| `jobs.start()`, `jobs.stop()` | Runs jobs in this process, or takes no new ones and waits for the rest. `sedim add` puts `start` into your app |
| `jobs.runDue({ forMs? })` | Runs what is due and returns. For serverless hosts |

A job has `run`, and if you want `attempts` (8), `timeoutMs` (10 minutes), `cron` and `timeZone` (UTC). `run` gets the input and `{ id, attempt, signal, done(tx) }`.

## Guarantees

- **Not lost.** Once `add` has returned, the job runs, also if every server stops at that moment.
- **One server at a time.** A server takes a job for a minute and renews that while it works. If it stops, another one takes over, and the first can no longer change the job.
- **Exactly once, for changes in your own database.** `job.done(tx)` ends the job in the same transaction as your changes. This needs Postgres or MySQL, with a driver that has transactions. On SQLite and MongoDB, keep `job.id` with your change.
- **At least once, for everything else.** A server can stop between sending an email and noting that down, and then the email is sent again. Pass `job.id` as the idempotency key where a service takes one.
- **Schedules** run once per time, however many servers there are. Times missed while all were off are made up for once.

`pnpm test:correctness` checks this on every database while servers are killed and connections cut.

## Together with other modules

With Sedim auth, login links, invitations and the other emails become jobs, so they are tried again when the mail service is away. They are stored encrypted, because they hold login links. The emails and pushes of the notifications module, and with it the pushes of chat, become jobs too. The uploads module removes its leftovers in one. It does not matter which module you add first.

## Limits

- Serverless hosting is for Next.js. Schedules, retries and `at` need a timer that calls a route every minute.
- Not on Cloudflare Workers. Use Cloudflare Queues and Cron Triggers there ([#118](https://github.com/Sedimie/Sedim/issues/118)).
- On SQLite, do not use `db.transaction(async ...)` while jobs run: it locks the whole file, and with a local libSQL file the lock can stay until the app restarts. Use `db.batch`.
- The input is JSON, up to 100,000 characters. Jobs run in no fixed order, and there are no priorities. There is no screen for failed jobs and no function that is called for them, only the log and `jobs.list()` ([#119](https://github.com/Sedimie/Sedim/issues/119)).
- Tested on one computer, with real Postgres, MySQL and MongoDB servers and SQLite files, not with Vercel, Neon or Turso ([#116](https://github.com/Sedimie/Sedim/issues/116)).
- In time zones with clock changes, a time between 1 and 3 at night can be skipped for a day.
