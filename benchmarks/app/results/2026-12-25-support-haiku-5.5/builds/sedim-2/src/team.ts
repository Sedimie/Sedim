/** The team domain comes from TEAM_DOMAIN. People whose email is exactly at that domain are the team. */
export function teamDomain(): string {
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  if (!domain) throw new Error('TEAM_DOMAIN is not set')
  return domain
}

export function isTeamEmail(email: string): boolean {
  const at = email.lastIndexOf('@')
  return at !== -1 && email.slice(at + 1).toLowerCase() === teamDomain()
}
