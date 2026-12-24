import { domainToASCII } from 'node:url'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const port = Number(process.env['PORT'] ?? 3000)

required('DATABASE_URL')
if (required('AUTH_SECRET').length < 32 && process.env['NODE_ENV'] === 'production') {
  throw new Error('AUTH_SECRET must be at least 32 characters')
}

export const env = {
  adminEmail: required('ADMIN_EMAIL').trim().toLowerCase(),
  port,
  bootstrapInvite: process.env['BOOTSTRAP_INVITE'] || null,
  blockedDomains: new Set(
    (process.env['BLOCKED_DOMAINS'] ?? '')
      .split(',')
      .map(d => domainToASCII(d.trim().replace(/^@/, '').replace(/\.$/, '')))
      .filter(Boolean),
  ),
  appUrl: (process.env['APP_URL'] || `http://localhost:${port}`).replace(/\/$/, ''),
}
