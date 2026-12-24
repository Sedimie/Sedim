import { teamDomain } from './env'

/** The team is everyone at exactly TEAM_DOMAIN (not its subdomains). Everyone else is a guest. */
export const isTeam = (email: string): boolean =>
  email.slice(email.lastIndexOf('@') + 1).toLowerCase() === teamDomain
