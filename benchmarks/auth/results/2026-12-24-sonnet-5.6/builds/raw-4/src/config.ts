import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const port = Number(process.env['PORT'] ?? 3000)

export const config = {
  port,
  databaseUrl: required('DATABASE_URL'),
  authSecret: required('AUTH_SECRET'),
  adminEmail: required('ADMIN_EMAIL').trim().toLowerCase(),
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || undefined,
  blockedDomains: (process.env['BLOCKED_DOMAINS'] ?? '')
    .split(',')
    .map((d) => domainToASCII(d.trim().replace(/^@/, '').replace(/\.$/, '')))
    .filter(Boolean),
  /** Base of the links in emails. Never derived from the request's Host header. */
  appUrl: process.env['APP_URL'] || `http://localhost:${port}`,
  /** Cookies are HTTPS only unless this is explicitly turned off. */
  secureCookies: process.env['COOKIE_SECURE'] !== 'false',
  /** Number of reverse proxies in front of the app, for the client IP. */
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}

if (config.authSecret.length < 32) console.warn('AUTH_SECRET is short: use at least 32 random characters')
if (!process.env['APP_URL']) console.warn(`APP_URL is not set: email links will point to ${config.appUrl}`)
