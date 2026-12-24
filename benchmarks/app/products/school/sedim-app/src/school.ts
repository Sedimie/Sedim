import { eq } from 'drizzle-orm'
import { db } from './db'
import { classes, profiles } from './db/schema'

/** classId is null for teachers. */
export const profileOf = async (userId: string) => (await db.select().from(profiles).where(eq(profiles.userId, userId)))[0]
/** What a signup code opens: a class, null for teachers, undefined for a wrong code. */
export async function classOf(code: unknown): Promise<string | null | undefined> {
  if (typeof code !== 'string' || !code) return undefined
  if (code === process.env['TEACHER_CODE']) return null
  return (await db.select().from(classes).where(eq(classes.code, code)))[0]?.id
}
export const textIn = (value: unknown, max: number) => (typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined)
