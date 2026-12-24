// Settings from the environment. Imported first, so that nothing starts with a setting missing.
function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set`)
  return value
}

required('DATABASE_URL')
if (required('AUTH_SECRET').length < 32) throw new Error('AUTH_SECRET needs at least 32 characters')

export const port = Number(process.env['PORT'] || 3000)
export const teamDomain = required('TEAM_DOMAIN').trim().toLowerCase().replace(/^@/, '')

// Links in emails start with APP_URL. Set it in production.
process.env['APP_URL'] ||= `http://localhost:${port}`
