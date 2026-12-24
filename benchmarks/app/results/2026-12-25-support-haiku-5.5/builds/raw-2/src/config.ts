function required(name: string): string {
  const value = process.env[name]
  if (!value || value.trim() === '') throw new Error(`Missing required environment variable ${name}`)
  return value.trim()
}

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: process.env['DATABASE_URL'] ?? 'file:app.db',
  authSecret,
  /** Lowercase domain without a leading "@", e.g. "example.com". */
  teamDomain: required('TEAM_DOMAIN').replace(/^@/, '').toLowerCase(),
  /** Set COOKIE_SECURE=true when serving over HTTPS. */
  cookieSecure: process.env['COOKIE_SECURE'] === 'true',
}
