import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'

export async function nameOf(userId: string): Promise<string | undefined> {
  const profile = await db.select().from(profiles).where(eq(profiles.userId, userId)).get()
  return profile?.name
}

export function isTeam(email: string): boolean {
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  return Boolean(domain && email.slice(email.lastIndexOf('@') + 1).toLowerCase() === domain)
}
