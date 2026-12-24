import { createHash, timingSafeEqual } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { db } from './db'
import { classes, profiles } from './db/schema'

export type Role = 'teacher' | 'student'
export type Access = { role: Role; classId: number | null }

/** Number of characters (code points), as people count them. */
export function charCount(s: string): number {
  return Array.from(s).length
}

/** A name with 1 to 60 characters after trimming. Returns the trimmed name, or null. */
export function validName(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const trimmed = name.trim()
  const n = charCount(trimmed)
  return n >= 1 && n <= 60 ? trimmed : null
}

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

/** What a signup code gives: the teacher code makes a teacher, a class code a student of that class. */
export async function accessForCode(code: unknown): Promise<Access | null> {
  if (typeof code !== 'string' || code.length === 0) return null
  const teacherCode = process.env['TEACHER_CODE']
  if (teacherCode && sameSecret(code, teacherCode)) return { role: 'teacher', classId: null }
  const [cls] = await db.select({ id: classes.id }).from(classes).where(eq(classes.code, code)).limit(1)
  return cls ? { role: 'student', classId: cls.id } : null
}

export async function profileOf(userId: unknown) {
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, String(userId))).limit(1)
  return row ?? null
}

export async function profileByEmail(email: string) {
  const [row] = await db.select().from(profiles).where(eq(profiles.email, email.trim().toLowerCase())).limit(1)
  return row ?? null
}

export type Profile = NonNullable<Awaited<ReturnType<typeof profileOf>>>

/** Teachers reach everybody. Students reach teachers and students of their own class, nobody else. */
export function mayTalkProfiles(a: Profile, b: Profile): boolean {
  if (a.role === 'teacher' || b.role === 'teacher') return true
  return a.classId !== null && a.classId === b.classId
}

/** Words of BLOCKED_WORDS, read at call time. */
export function blockedWords(): string[] {
  return (process.env['BLOCKED_WORDS'] ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replaces each whole word of BLOCKED_WORDS (any case) with ***. */
export function censor(text: string): string {
  const words = blockedWords()
  if (words.length === 0) return text
  // Longest first, so that a longer word is not cut short by a shorter one.
  words.sort((a, b) => b.length - a.length)
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${words.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_])`, 'giu')
  return text.replace(re, '***')
}
