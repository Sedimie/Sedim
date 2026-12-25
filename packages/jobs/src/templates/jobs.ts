// src/sedim/jobs/jobs.ts
// The background jobs of your app. This is the only file here you need to change. Recipes are in AGENTS.md.

import type { Definitions, JobSettings } from './engine.js'

export const appJobs = {
  // 'send-report': {
  //   run: async ({ userId }: { userId: string }, job) => {
  //     await sendReport(userId, { idempotencyKey: job.id })
  //   },
  // },
  // 'clean-up': { cron: '0 3 * * *', timeZone: 'Europe/Berlin', run: async () => { await cleanUp() } },
} satisfies Definitions

export const settings: JobSettings = {}
