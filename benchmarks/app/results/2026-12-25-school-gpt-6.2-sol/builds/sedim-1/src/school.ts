import { eq } from 'drizzle-orm'
import { db } from './db'
import { classes, profiles } from './db/schema'

export function trimmedText(value: unknown, max: number) {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (trimmed && Array.from(value).length <= max) return trimmed
}

export async function profileOf(userId: string) {
  return db.select().from(profiles).where(eq(profiles.userId, userId)).get()
}

export async function enrollmentFor(code: unknown) {
  if (typeof code !== 'string' || !code) return
  if (code === process.env.TEACHER_CODE) {
    return { role: 'teacher' as const, classId: null }
  }

  const schoolClass = await db.select({ id: classes.id }).from(classes)
    .where(eq(classes.code, code)).get()
  if (schoolClass) return { role: 'student' as const, classId: schoolClass.id }
}
