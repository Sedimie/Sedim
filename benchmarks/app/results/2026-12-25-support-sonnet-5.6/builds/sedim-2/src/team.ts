const teamDomain = process.env['TEAM_DOMAIN']?.trim().toLowerCase().replace(/^@/, '')
if (!teamDomain) throw new Error('TEAM_DOMAIN is not set')

/** Exactly this domain: subdomains and look-alikes are guests. */
export const isTeam = (email: string): boolean => email.slice(email.lastIndexOf('@') + 1).toLowerCase() === teamDomain
