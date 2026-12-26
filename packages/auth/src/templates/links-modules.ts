// src/sedim/auth/links.ts
// Connects auth to the other Sedim modules in this app. `sedim add` keeps this file up to date.

// #if jobs
import { jobs } from '../jobs/index.js'
// #endif
import type { AuthConfig } from './adapters/framework/framework-config.js'

export const authLinks: Partial<AuthConfig> = {
  // #if jobs
  // emails become background jobs, so they are tried again when the mail service is away
  queueEmail: async mail => jobs.add('auth.email', (await import('./jobs.js')).sealEmail(mail)),
  // #endif
  // #if payments
  // nobody keeps paying for a deleted account. Loaded when it is used, because payments import auth
  checkDelete: async userId => (await import('../payments/config.js')).payments.checkEnd(userId),
  onDelete: async userId => (await import('../payments/config.js')).payments.endFor(userId),
  // #endif
}
