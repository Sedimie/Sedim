// src/sedim/jobs/links.ts
// Jobs of the other Sedim modules in this app. `sedim add` keeps this file up to date.

export const linkedJobs = {
  // #if auth
  // tried for 15 minutes, as long as a login link works
  'auth.email': { attempts: 5, run: async (input: { sealed: string }) => (await import('../auth/jobs.js')).sendQueuedEmail(input) },
  // #endif
  // #if notifications
  'notifications.email': { run: async (input: { sealed: string }) => (await import('../notifications/jobs.js')).runTask(input) },
  // tried for about 15 minutes, because nobody needs a late one
  'notifications.push': { attempts: 5, run: async (input: { sealed: string }) => (await import('../notifications/jobs.js')).runTask(input) },
  // #endif
  // #if uploads
  // removes uploads that were never finished, and what is left of removed ones
  'uploads.clean-up': { cron: '17 * * * *', run: async () => (await import('../uploads/config.js')).uploads.cleanUp() },
  // #endif
  // #if payments
  // asks Stripe about everybody once a day, in case one of its events was lost
  'payments.check': { cron: '37 * * * *', run: async () => (await import('../payments/config.js')).payments.checkOld() },
  // #endif
}
