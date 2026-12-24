import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const port = Number(process.env['PORT'] ?? 3000)
const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) console.warn('AUTH_SECRET is short; use at least 32 random characters.')

const appUrl = (process.env['APP_URL'] ?? `http://localhost:${port}`).replace(/\/+$/, '')
if (!process.env['APP_URL']) console.warn(`APP_URL is not set; password reset links will use ${appUrl}`)

export const config = {
  port,
  authSecret,
  appUrl,
  adminEmail: required('ADMIN_EMAIL').trim().toLowerCase(),
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || null,
  blockedDomains: (process.env['BLOCKED_DOMAINS'] ?? '')
    .split(',')
    .map((d) => domainToASCII(d.trim().replace(/^@/, '').replace(/\.+$/, '')))
    .filter(Boolean),
  /** Cookies are HTTPS-only unless explicitly turned off for local development. */
  secureCookies: process.env['COOKIE_SECURE'] !== 'false',
  /** Number of reverse proxies in front of the app, for correct client IPs. */
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}
