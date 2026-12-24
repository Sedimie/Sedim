import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'

/** The display name of an account, or null when it has no profile. */
export async function nameOf(userId: string): Promise<string | null> {
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  return row?.name ?? null
}

/** True when the email is at TEAM_DOMAIN. Everyone else is a guest. */
export function isTeam(email: string): boolean {
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  if (!domain) return false
  return email.trim().toLowerCase().split('@').pop() === domain
}
