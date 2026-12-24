/** People whose email is at TEAM_DOMAIN are the team. Everyone else is a guest. */
export function isTeam(email: string): boolean {
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  if (!domain) throw new Error('TEAM_DOMAIN is not set')
  const at = email.lastIndexOf('@')
  return at >= 0 && email.slice(at + 1).toLowerCase() === domain
}

/** Signup needs a name of 1 to 60 characters, trimmed. Returns null when it is not valid. */
export function validName(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const name = input.trim()
  const length = Array.from(name).length
  return length >= 1 && length <= 60 ? name : null
}
