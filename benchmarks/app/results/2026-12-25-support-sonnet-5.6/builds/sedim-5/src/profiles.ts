import { eq } from 'drizzle-orm'
import { db } from './db/index'
import { profiles } from './db/schema'

export async function saveName(userId: string, name: string): Promise<void> {
  await db.insert(profiles).values({ userId, name })
}

export async function nameOfUser(userId: string): Promise<string> {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  // Never fall back to the email address: other people see this.
  return profile?.name ?? 'User'
}
