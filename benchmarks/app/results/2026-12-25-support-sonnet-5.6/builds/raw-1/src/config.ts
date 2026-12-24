function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Environment variable ${name} is required`)
  return value
}

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) console.warn('AUTH_SECRET is short. Use at least 32 random characters.')

const teamDomain = required('TEAM_DOMAIN').toLowerCase().replace(/^@/, '')

export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: required('DATABASE_URL'),
  authSecret,
  teamDomain,
  /** Base of the links in emails. Never taken from request headers. */
  appUrl: (process.env['APP_URL'] ?? `https://${teamDomain}`).replace(/\/+$/, ''),
  secureCookies: process.env['NODE_ENV'] === 'production',
  /** Number of reverse proxies in front of the server, so that rate limits see real client addresses. */
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}

export const isTeam = (email: string): boolean => email.slice(email.lastIndexOf('@') + 1) === config.teamDomain
