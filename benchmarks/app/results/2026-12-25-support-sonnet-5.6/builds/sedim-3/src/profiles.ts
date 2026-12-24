import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'

export async function nameOfUser(userId: string): Promise<string | undefined> {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  return profile?.name
}
