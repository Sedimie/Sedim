import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const port = Number(required('PORT'))
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT is not a valid port')

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 16) throw new Error('AUTH_SECRET must be at least 16 characters (use 32 random bytes)')

export const config = {
  port,
  databaseUrl: required('DATABASE_URL'),
  authSecret,
  adminEmail: required('ADMIN_EMAIL').toLowerCase(),
  bootstrapInvite: required('BOOTSTRAP_INVITE'),
  blockedDomains: (process.env['BLOCKED_DOMAINS'] ?? '')
    .split(',')
    .map((d) => domainToASCII(d.trim().replace(/^@/, '').replace(/\.$/, '')))
    .filter(Boolean),
  /** Public base URL for emailed links. Never derived from the request's Host header. */
  appUrl: (process.env['APP_URL'] ?? `http://localhost:${port}`).replace(/\/$/, ''),
  secureCookies: process.env['COOKIE_SECURE'] !== 'false',
  /** Number of reverse proxies in front of the app, for correct client IPs. */
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}
