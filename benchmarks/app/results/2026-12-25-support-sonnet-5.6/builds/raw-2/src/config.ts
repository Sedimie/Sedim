function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const teamDomain = required('TEAM_DOMAIN').toLowerCase().replace(/^@/, '')

export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: required('DATABASE_URL'),
  authSecret: required('AUTH_SECRET'),
  teamDomain,
  /** Base of the links in emails. Never taken from the request's Host header. */
  appUrl: (process.env['APP_URL'] ?? `https://${teamDomain}`).replace(/\/+$/, ''),
  secureCookies: process.env['NODE_ENV'] === 'production',
  /** Number of reverse proxies in front of the server, for the client's IP address. */
  trustProxy: Number(process.env['TRUST_PROXY'] ?? 0),
}

if (config.authSecret.length < 32) console.warn('AUTH_SECRET is short; use at least 32 random characters')

export const isTeamEmail = (email: string): boolean => email.slice(email.lastIndexOf('@') + 1) === config.teamDomain
