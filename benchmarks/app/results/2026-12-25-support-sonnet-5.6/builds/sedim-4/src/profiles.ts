import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'

export async function saveName(userId: string, name: string): Promise<void> {
  await db.insert(profiles).values({ userId, name })
}

export async function nameOf(userId: string): Promise<string> {
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  // Never fall back to the email address: other people see this.
  return row?.name ?? 'Unknown'
}

/** The name as stored, or null if it is not 1 to 60 characters. */
export function cleanName(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const name = input.trim()
  const length = [...name].length
  return length >= 1 && length <= 60 ? name : null
}
