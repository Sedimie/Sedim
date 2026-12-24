import { eq } from 'drizzle-orm'
import { db } from './db/index'
import { profiles } from './db/schema'

/** The team domain from the environment, in lower case. Empty when not set. */
export function teamDomain(): string {
  return (process.env['TEAM_DOMAIN'] ?? '').trim().toLowerCase()
}

/** True when the email is at TEAM_DOMAIN exactly. `x@sub.domain` and `x@domain.evil` are guests. */
export function isTeamEmail(email: string): boolean {
  const domain = teamDomain()
  const at = email.lastIndexOf('@')
  return domain !== '' && at >= 0 && email.slice(at + 1).toLowerCase() === domain
}

/** The name stored at signup. Empty when there is no profile. */
export async function profileName(userId: string): Promise<string> {
  const [row] = await db.select({ name: profiles.name }).from(profiles).where(eq(profiles.userId, userId)).limit(1)
  return row?.name ?? ''
}
