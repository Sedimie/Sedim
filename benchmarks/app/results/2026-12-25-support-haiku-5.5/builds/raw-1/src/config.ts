function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

const port = Number(process.env['PORT'] ?? 3000)

export const config = {
  port,
  databaseUrl: process.env['DATABASE_URL'] ?? 'file:app.db',
  authSecret: required('AUTH_SECRET'),
  // Email domain of team members, e.g. "example.com". Everyone else is a guest.
  teamDomain: required('TEAM_DOMAIN').replace(/^@/, '').toLowerCase(),
  appUrl: process.env['APP_URL'] ?? `http://localhost:${port}`,
  secureCookies: process.env['NODE_ENV'] === 'production',
}
