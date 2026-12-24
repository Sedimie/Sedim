function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} must be set`)
  return value
}

const teamDomain = required('TEAM_DOMAIN').trim().replace(/^@/, '').toLowerCase()

export const config = {
  port: Number(process.env['PORT'] || 3000),
  databaseUrl: required('DATABASE_URL'),
  authSecret: required('AUTH_SECRET'),
  teamDomain,
  /** Where links in emails point. Never taken from the request's Host header. */
  appUrl: (process.env['APP_URL'] || `https://${teamDomain}`).replace(/\/+$/, ''),
  production: process.env['NODE_ENV'] === 'production',
  /** Number of reverse proxies in front of the server. */
  trustProxy: Number(process.env['TRUST_PROXY'] || 0),
}

if (config.authSecret.length < 32) console.warn('AUTH_SECRET is short; use at least 32 random characters')

export const isTeam = (email: string) => email.slice(email.lastIndexOf('@') + 1) === config.teamDomain
