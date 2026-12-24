/** All settings come from the environment. */

const authSecret = process.env['AUTH_SECRET']
if (!authSecret) {
  throw new Error('AUTH_SECRET must be set')
}

export const config = {
  port: Number(process.env['PORT'] ?? 3000),
  databaseUrl: process.env['DATABASE_URL'] ?? 'file:app.db',
  authSecret,
  /** Email domain of team members, e.g. "example.com". Empty means nobody is a team member. */
  teamDomain: (process.env['TEAM_DOMAIN'] ?? '').trim().replace(/^@/, '').toLowerCase(),
  /** Public base URL used in emailed links. */
  publicUrl: process.env['PUBLIC_URL'] ?? `http://localhost:${process.env['PORT'] ?? 3000}`,
  secureCookies: process.env['NODE_ENV'] === 'production',
}
