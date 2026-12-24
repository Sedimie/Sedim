// Auth settings, read once from the environment. The server refuses to start without the required ones.
import { normalizeDomain, normalizeEmail } from './core/email-address'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const secret = required('AUTH_SECRET')
if (secret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

const adminEmail = normalizeEmail(required('ADMIN_EMAIL'))
if (!adminEmail) throw new Error('ADMIN_EMAIL is not a valid email address')

const blockedDomains = new Set(
  (process.env['BLOCKED_DOMAINS'] ?? '')
    .split(',')
    .map(d => d.trim())
    .filter(Boolean)
    .map(d => {
      const domain = normalizeDomain(d)
      // a typo here must not silently let a domain through
      if (!domain) throw new Error(`BLOCKED_DOMAINS has an invalid domain: ${d}`)
      return domain
    }),
)

export const authConfig = {
  secret,
  adminEmail,
  blockedDomains,
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || null,
  /** Public address of the app, used in emailed links. Never taken from the request's Host header. */
  appUrl: (process.env['APP_URL'] || `http://localhost:${process.env['PORT'] ?? 3000}`).replace(/\/+$/, ''),
  secureCookies: process.env['NODE_ENV'] === 'production',
}
