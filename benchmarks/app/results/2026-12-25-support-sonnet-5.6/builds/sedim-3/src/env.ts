// Settings, checked once at startup so a missing one stops the server instead of failing later.
function required(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} must be set`)
  return value
}

required('DATABASE_URL')
if (required('AUTH_SECRET').length < 32) throw new Error('AUTH_SECRET must be at least 32 characters')

export const teamDomain = required('TEAM_DOMAIN').replace(/^@/, '').toLowerCase()
