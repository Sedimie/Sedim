/**
 * Team members are the people whose email is at TEAM_DOMAIN. Everyone else is a guest.
 * Read at call time, so tests can change the setting.
 */
export function isTeamEmail(email: string): boolean {
  const domain = (process.env['TEAM_DOMAIN'] ?? '').trim().replace(/^@/, '').toLowerCase()
  if (domain === '') return false
  return email.toLowerCase().endsWith(`@${domain}`)
}
