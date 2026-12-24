import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const secret = required('AUTH_SECRET')
if (secret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

export const config = {
  secret,
  adminEmail: required('ADMIN_EMAIL').trim().toLowerCase(),
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || null,
  blockedDomains: new Set(
    (process.env['BLOCKED_DOMAINS'] ?? '')
      .split(',')
      .map(d => domainToASCII(d.trim().replace(/^@/, '').replace(/\.$/, '')))
      .filter(Boolean),
  ),
  /** Public origin put in front of emailed links, such as https://app.example.com */
  appUrl: (process.env['APP_URL'] ?? '').replace(/\/$/, ''),
  secureCookies: process.env['NODE_ENV'] === 'production',
}
