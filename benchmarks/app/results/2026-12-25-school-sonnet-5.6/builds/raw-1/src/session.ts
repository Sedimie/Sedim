import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { randomToken, sha256 } from './crypto'
import { db } from './db/index'
import { sessions, users } from './db/schema'
import { closeStreams } from './events'
import { fail } from './http'

const SESSION_COOKIE = 'session'
const SESSION_MS = 30 * 24 * 60 * 60 * 1000

export const cookieOptions = (req: Request): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: req.secure || process.env['NODE_ENV'] === 'production',
  path: '/',
})

export async function findSession(req: Request) {
  const token: unknown = req.cookies[SESSION_COOKIE]
  if (typeof token !== 'string' || !token) return null
  const [row] = await db.select().from(sessions).innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, Date.now())))
  return row ? { session: row.sessions, user: row.users } : null
}

export async function requireSession(req: Request) {
  return await findSession(req) ?? fail(401, 'Not signed in')
}

export async function endSession(userId: number, sessionId: string): Promise<boolean> {
  const ended = await db.delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId))).returning()
  if (ended.length) closeStreams(userId, sessionId)
  return ended.length > 0
}

/** Ends whatever session this client currently has. */
export async function signOut(req: Request, res: Response) {
  const current = await findSession(req)
  if (current) await endSession(current.user.id, current.session.id)
  res.clearCookie(SESSION_COOKIE, cookieOptions(req))
}

export async function signIn(req: Request, res: Response, userId: number) {
  await signOut(req, res)
  const token = randomToken()
  const now = Date.now()
  await db.delete(sessions).where(lte(sessions.expiresAt, now))
  await db.insert(sessions).values({
    id: randomToken(16), tokenHash: sha256(token), userId, createdAt: now, expiresAt: now + SESSION_MS,
  })
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_MS })
}
