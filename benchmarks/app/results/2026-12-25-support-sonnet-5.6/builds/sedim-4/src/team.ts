/** The team is everyone with an email address at TEAM_DOMAIN (exactly, not at a subdomain). */
export function isTeam(email: string): boolean {
  const domain = process.env['TEAM_DOMAIN']!.trim().replace(/^@/, '').toLowerCase()
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase() === domain
}
