import { eq } from 'drizzle-orm'
import { db } from './db'
import { classes, profiles } from './db/schema'

export async function profileOf(userId: string) {
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  return profile
}

/** What a signup code makes of a new account, or nothing if the code is not valid. */
export async function roleFor(code: unknown): Promise<{ role: 'teacher' | 'student'; classId: string | null } | undefined> {
  if (typeof code !== 'string' || code === '') return
  if (code === process.env['TEACHER_CODE']) return { role: 'teacher', classId: null }
  const [found] = await db.select({ id: classes.id }).from(classes).where(eq(classes.code, code))
  if (found) return { role: 'student', classId: found.id }
}

export const validName = (name: unknown): name is string =>
  typeof name === 'string' && name.trim() !== '' && [...name].length <= 60
