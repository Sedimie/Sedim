function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

const port = Number(process.env['PORT'] ?? 3000)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error(`PORT is not a valid port: ${process.env['PORT']}`)
}

export const config = {
  port,
  databaseUrl: required('DATABASE_URL'),
  authSecret: required('AUTH_SECRET'),
  teamDomain: required('TEAM_DOMAIN').replace(/^@/, '').toLowerCase(),
  /** Public base URL, used in links sent by email. */
  appUrl: process.env['APP_URL'] ?? `http://localhost:${port}`,
  isProd: process.env['NODE_ENV'] === 'production',
}
