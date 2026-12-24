// ── Auth configuration ────────────────────────────────────────
// Settings come from the environment. The app refuses to start without the required ones.

import type { AuthConfig } from './adapters/framework/framework-config'
import { dbAdapter } from '../auth-adapter'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const secret = required('AUTH_SECRET')
if (secret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

const bootstrapInvite = process.env['BOOTSTRAP_INVITE']

export const authConfig: AuthConfig = {
  db: dbAdapter,
  secret,
  adminEmail: required('ADMIN_EMAIL'),
  ...(bootstrapInvite ? { bootstrapInvite } : {}),
  blockedDomains: (process.env['BLOCKED_DOMAINS'] ?? '').split(',').map(d => d.trim()).filter(Boolean),
  appUrl: process.env['APP_URL'] || `http://localhost:${process.env['PORT'] || 3000}`,
}
