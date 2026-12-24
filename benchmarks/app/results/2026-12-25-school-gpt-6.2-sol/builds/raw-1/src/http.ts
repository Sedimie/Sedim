import type { Request, Response } from 'express'
import { and, eq } from 'drizzle-orm'
import { db, writeDb } from './db'
import { sessions, users } from './db/schema'

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export function fail(status: number, message: string): never {
  throw new HttpError(status, message)
}

export function inputString(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max) {
    fail(400, `Invalid ${field}`)
  }
  return value
}

export function emailAddress(value: unknown): string {
  const email = inputString(value, 254, 'email').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Invalid email')
  return email
}

export const cookieOptions = { signed: true, httpOnly: true, sameSite: 'lax' } as const

export async function currentUser(req: Request) {
  const id = req.signedCookies.session
  if (typeof id !== 'string') fail(401, 'Sign in required')
  const [result] = await db.select({ user: users }).from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id)).where(eq(sessions.id, id))
  if (!result) fail(401, 'Sign in required')
  return result.user
}

export async function clearSession(req: Request, res: Response) {
  const id = req.signedCookies.session
  if (typeof id === 'string') await writeDb(() => db.delete(sessions).where(eq(sessions.id, id)))
  res.clearCookie('session', cookieOptions)
}

export function sessionOf(userId: string, sessionId: string) {
  return and(eq(sessions.userId, userId), eq(sessions.id, sessionId))
}
