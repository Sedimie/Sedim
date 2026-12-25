// src/sedim/auth/config.ts
// ── Auth configuration ────────────────────────────────────────
// Wires auth to your project. Who may sign up, and what happens then, is in rules.ts.
// Everything else in src/sedim/auth/ is stamped and ready to use.

import type { AuthConfig } from './adapters/framework/framework-config.js'
import { dbAdapter } from '../auth-adapter.js'
import { authLinks } from './links.js'
import { authRules } from './rules.js'
{{PROVIDERS_IMPORT}}

export const authConfig: AuthConfig = {
  db: dbAdapter,
  rules: authRules,
  ...authLinks,

  // Your AUTH_SECRET env var — never hardcode this
  secret: process.env['AUTH_SECRET']!,

{{PROVIDERS_CONFIG}}
  // Must be the path where the auth routes are mounted: email links and OAuth callbacks use it.
  basePath: '{{API_BASE_PATH}}',

  // Emails go out with the SMTP_* env vars, or with sendEmail in rules.ts.

  // Defaults to true in production automatically.
  // secureCookies: process.env['NODE_ENV'] === 'production',
}
