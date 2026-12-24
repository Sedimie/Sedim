// src/sedim/auth/config.ts
// ── Auth configuration ────────────────────────────────────────
// Wires auth to your project. Who may sign up, and what happens then, is in rules.ts.
// Everything else in src/sedim/auth/ is stamped and ready to use.

import type { AuthConfig } from './adapters/framework/framework-config'
import { dbAdapter } from '../auth-adapter'
import { authRules } from './rules'


export const authConfig: AuthConfig = {
  db: dbAdapter,
  rules: authRules,

  // Your AUTH_SECRET env var — never hardcode this
  secret: process.env['AUTH_SECRET']!,


  // Must be the path where the auth routes are mounted: email links and OAuth callbacks use it.
  basePath: '/auth',

  // Emails go out with the SMTP_* env vars, or with sendEmail in rules.ts.

  // Defaults to true in production automatically.
  // secureCookies: process.env['NODE_ENV'] === 'production',
}
