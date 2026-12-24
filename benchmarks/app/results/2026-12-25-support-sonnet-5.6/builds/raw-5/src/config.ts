function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const authSecret = required('AUTH_SECRET')
if (authSecret.length < 32) {
  console.warn('AUTH_SECRET is shorter than 32 characters; use a long random value in production.')
}

const teamDomain = required('TEAM_DOMAIN').toLowerCase().replace(/^@/, '')

export const config = {
  port: Number(process.env['PORT'] || 3000),
  authSecret,
  teamDomain,
  /** Base of the links in emails. Never taken from the request's Host header. */
  appUrl: (process.env['APP_URL'] || `https://${teamDomain}`).replace(/\/+$/, ''),
}
