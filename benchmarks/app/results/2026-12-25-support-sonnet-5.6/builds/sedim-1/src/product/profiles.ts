import { eq } from 'drizzle-orm'
import { db } from '../db'
import { profiles } from '../db/schema'

export async function saveName(userId: string, name: string): Promise<void> {
  await db.insert(profiles).values({ userId, name })
}

export async function nameOf(userId: string): Promise<string> {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  // never fall back to the email address: other people see this
  return profile?.name ?? 'Unknown'
}
