// src/sedim/jobs/links.ts
// Jobs of the other Sedim modules in this app. `sedim add` keeps this file up to date.

export const linkedJobs = {
  // #if auth
  // tried for 15 minutes, as long as a login link works
  'auth.email': { attempts: 5, run: async (input: { sealed: string }) => (await import('../auth/jobs.js')).sendQueuedEmail(input) },
  // #endif
}
