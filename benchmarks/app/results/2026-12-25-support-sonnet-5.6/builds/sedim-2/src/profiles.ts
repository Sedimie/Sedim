import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'

export async function saveName(userId: string, name: string): Promise<void> {
  await db.insert(profiles).values({ userId, name })
}

export async function findName(userId: string): Promise<string | undefined> {
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  return row?.name
}
