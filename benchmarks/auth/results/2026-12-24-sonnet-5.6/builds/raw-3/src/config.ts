import { normalizeDomain, normalizeEmail } from './email'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 16) throw new Error('AUTH_SECRET must be at least 16 characters (use 32+ random bytes)')

const adminEmail = normalizeEmail(required('ADMIN_EMAIL'))
if (!adminEmail) throw new Error('ADMIN_EMAIL is not a valid email address')

const port = Number(process.env['PORT'] || 3000)

const blockedDomains = (process.env['BLOCKED_DOMAINS'] ?? '')
  .split(',')
  .map((entry) => entry.trim().replace(/^@/, ''))
  .filter(Boolean)
  .map((entry) => {
    const domain = normalizeDomain(entry)
    // A typo here must not silently unblock a domain.
    if (!domain) throw new Error(`BLOCKED_DOMAINS has an invalid entry: ${entry}`)
    return domain
  })

export const config = {
  port,
  authSecret,
  adminEmail,
  blockedDomains,
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || null,
  /** Public base URL used in emailed links. Never derived from the request's Host header. */
  appUrl: (process.env['APP_URL'] || `http://localhost:${port}`).replace(/\/+$/, ''),
  production: process.env['NODE_ENV'] === 'production',
  /** Number of reverse proxies in front of the app. */
  trustProxy: Number(process.env['TRUST_PROXY'] || 0),
}
