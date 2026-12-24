import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { db } from './db/index'
import { passwordResets, pendingLogins, sessions, totpSetups, users } from './db/schema'
import { closeStreams } from './events'
import { fail, hmac, randomToken } from './lib'

export const SESSION_COOKIE = 'kram_session'
const SESSION_MS = 30 * 24 * 60 * 60 * 1000

export const cookieOptions = (req: Request): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: req.secure || process.env['NODE_ENV'] === 'production',
  path: '/',
})

export async function currentSession(req: Request) {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string') return null
  const [row] = await db.select({ session: sessions, user: users }).from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hmac('session', token)), gt(sessions.expiresAt, Date.now())))
  return row ?? null
}

export async function requireSession(req: Request) {
  return (await currentSession(req)) ?? fail(401, 'Not signed in')
}

export async function endSession(id: string) {
  await db.delete(sessions).where(eq(sessions.id, id))
  closeStreams((stream) => stream.sessionId === id)
}

/** Signs out whoever was signed in with this request's cookie and signs in `userId`. */
export async function startSession(req: Request, res: Response, userId: string) {
  const previous = await currentSession(req)
  if (previous) await endSession(previous.session.id)
  const token = randomToken()
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: hmac('session', token),
    userId,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_MS,
  })
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_MS })
}

export async function removeExpired() {
  const now = Date.now()
  for (const table of [sessions, pendingLogins, totpSetups, passwordResets]) {
    await db.delete(table).where(lte(table.expiresAt, now))
  }
}
