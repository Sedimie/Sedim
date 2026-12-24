import { normalizeDomain, normalizeEmail } from './email'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 16) throw new Error('AUTH_SECRET must be at least 16 characters')
if (authSecret.length < 32) console.warn('AUTH_SECRET is short; use at least 32 random characters')

const adminEmail = normalizeEmail(required('ADMIN_EMAIL'))
if (!adminEmail) throw new Error('ADMIN_EMAIL is not a valid email address')

const port = Number(process.env['PORT'] || 3000)

const appUrl = process.env['APP_URL']?.trim()
if (!appUrl) console.warn('APP_URL is not set; password reset links will point at localhost')

const trustProxy = Number(process.env['TRUST_PROXY'] || 0)

export const config = {
  port,
  authSecret,
  adminEmail,
  bootstrapInvite: required('BOOTSTRAP_INVITE'),
  blockedDomains: (process.env['BLOCKED_DOMAINS'] ?? '')
    .split(',')
    .map((d) => normalizeDomain(d.trim().replace(/^@/, '')))
    .filter((d): d is string => d !== null),
  /** Base of emailed links. Never taken from the request's Host header. */
  appUrl: (appUrl || `http://localhost:${port}`).replace(/\/+$/, ''),
  /** Number of reverse proxies in front of the server, for the client IP. */
  trustProxy,
  /** Cookies are Secure unless explicitly running in development or test. */
  secureCookies: !['development', 'test'].includes(process.env['NODE_ENV'] ?? ''),
}
