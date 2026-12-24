import { config } from './config'

/** Team members have an email at TEAM_DOMAIN. Everyone else is a guest. */
export function isTeamEmail(email: string): boolean {
  return email.toLowerCase().endsWith(`@${config.teamDomain}`)
}
