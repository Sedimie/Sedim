import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const port = Number(process.env['PORT'] || 3000)
const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

export const env = {
  port,
  authSecret,
  databaseUrl: required('DATABASE_URL'),
  adminEmail: required('ADMIN_EMAIL').toLowerCase(),
  bootstrapInvite: required('BOOTSTRAP_INVITE'),
  blockedDomains: new Set(
    (process.env['BLOCKED_DOMAINS'] ?? '')
      .split(',')
      .map(d => domainToASCII(d.trim().replace(/^@/, '').replace(/\.$/, '')))
      .filter(Boolean),
  ),
  /** Public address used in emailed links. Never taken from the request's Host header. */
  appUrl: (process.env['APP_URL'] || `http://localhost:${port}`).replace(/\/+$/, ''),
}
