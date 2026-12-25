// src/sedim/auth/links.ts
// Connects auth to the other Sedim modules in this app. `sedim add` keeps this file up to date.

import { jobs } from '../jobs/index.js'
import type { AuthConfig } from './adapters/framework/framework-config.js'

export const authLinks: Partial<AuthConfig> = {
  // emails become background jobs, so they are tried again when the mail service is away
  queueEmail: async mail => jobs.add('auth.email', (await import('./jobs.js')).sealEmail(mail)),
}
