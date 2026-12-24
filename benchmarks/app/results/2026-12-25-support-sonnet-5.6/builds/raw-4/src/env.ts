function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const teamDomain = required('TEAM_DOMAIN').toLowerCase().replace(/^@/, '')
const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) console.warn('AUTH_SECRET is short; use at least 32 random characters in production')

export const env = {
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: required('DATABASE_URL'),
  authSecret,
  teamDomain,
  /** Base of the links in emails. Never taken from request headers. */
  appUrl: (process.env['APP_URL'] ?? `https://${teamDomain}`).replace(/\/+$/, ''),
  secureCookies: process.env['NODE_ENV'] === 'production',
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}
