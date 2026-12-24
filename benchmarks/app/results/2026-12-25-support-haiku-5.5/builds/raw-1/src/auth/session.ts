import type { NextFunction, Request, Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { db } from '../db'
import { sessions, users } from '../db/schema'
import { hmac, randomToken } from '../crypto'
import { config } from '../config'
import { fail } from '../http'

export const SESSION_COOKIE = 'sid'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const PENDING_TTL_MS = 5 * 60 * 1000

export type UserRow = typeof users.$inferSelect
export type Found = { sessionId: string; token: string; user: UserRow }

export function publicUser(user: UserRow) {
  return { id: user.id, email: user.email, name: user.name }
}

export function setSessionCookie(res: Response, token: string, maxAge: number): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    path: '/',
    maxAge,
  })
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/' })
}

/** Creates a session row and sets its cookie. A pending session is not logged in yet. */
export async function createSession(res: Response, userId: string, pending: boolean): Promise<void> {
  const token = randomToken()
  const ttl = pending ? PENDING_TTL_MS : SESSION_TTL_MS
  const now = new Date()
  await db.insert(sessions).values({
    id: randomUUID(),
    userId,
    tokenHash: hmac(token),
    pending,
    createdAt: now,
    expiresAt: new Date(now.getTime() + ttl),
  })
  setSessionCookie(res, token, ttl)
}

export async function findSession(req: Request, pending: boolean): Promise<Found | null> {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string') return null
  const [row] = await db
    .select({ sessionId: sessions.id, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, hmac(token)),
        eq(sessions.pending, pending),
        gt(sessions.expiresAt, new Date()),
      ),
    )
    .limit(1)
  return row ? { sessionId: row.sessionId, token, user: row.user } : null
}

/** Middleware: the request must carry a logged-in session, or it gets 401. */
export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const found = await findSession(req, false)
  if (!found) {
    fail(res, 401, 'Not logged in')
    return
  }
  res.locals['auth'] = found
  next()
}

export function authOf(res: Response): Found {
  return res.locals['auth'] as Found
}
