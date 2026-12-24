// src/sedim/auth/config.ts
// ── Auth configuration ────────────────────────────────────────
// Wires auth to this project's database and environment.

import type { AuthConfig } from './adapters/framework/framework-config'
import { dbAdapter } from '../auth-adapter'
import { env } from '../../env'

export const authConfig: AuthConfig = {
  db: dbAdapter,
  secret: env.authSecret,
  appUrl: env.appUrl,
  adminEmail: env.adminEmail,
  blockedDomains: env.blockedDomains,

  // Defaults to true when NODE_ENV=production.
  // secureCookies: true,
}
