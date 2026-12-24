import type { NextFunction, Request, Response } from 'express'
import { and, eq, gt, inArray } from 'drizzle-orm'
import { config, SESSION_TTL_MS } from '../config.js'
import { db } from '../db/index.js'
import { sessions, users } from '../db/schema.js'
import { randomToken, safeEqual } from '../lib/crypto.js'
import { forbidden, unauthorized } from '../lib/http.js'
import { closeStreamsWhere } from '../chat/events.js'

export const SESSION_COOKIE = 'sid'
export const CSRF_COOKIE = 'csrf'
export const CSRF_HEADER = 'x-csrf-token'

export type UserRow = typeof users.$inferSelect

declare global {
  namespace Express {
    interface Request {
      /** Signed-in user, set by `loadSession`. Contains secrets: never send it as is. */
      user?: UserRow
      sessionId?: string
    }
  }
}

/** The user as the API shows it everywhere. */
export function publicUser(u: UserRow) {
  return { id: u.id, email: u.email }
}

/** Attaches the signed-in user (from the signed session cookie) to the request, if any. */
export async function loadSession(req: Request, _res: Response, next: NextFunction) {
  const sid = req.signedCookies?.[SESSION_COOKIE]
  if (typeof sid !== 'string') return next()

  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, sid), gt(sessions.expiresAt, Date.now())))
    .limit(1)
  if (row) {
    req.user = row.user
    req.sessionId = row.session.id
  }
  next()
}

/** Returns the signed-in user or throws 401. */
export function currentUser(req: Request): UserRow {
  if (!req.user) throw unauthorized()
  return req.user
}

/** Returns the signed-in teacher or throws 401 / 403. */
export function currentTeacher(req: Request): UserRow {
  const user = currentUser(req)
  if (user.role !== 'teacher') throw forbidden('Teachers only')
  return user
}

/** Double-submit CSRF check for POST requests under /auth. */
export function csrfCheck(req: Request, _res: Response, next: NextFunction) {
  if (req.method !== 'POST') return next()
  const cookie = req.cookies?.[CSRF_COOKIE]
  const header = req.get(CSRF_HEADER)
  if (typeof cookie !== 'string' || !header || !safeEqual(cookie, header)) {
    return next(forbidden('CSRF token missing or wrong'))
  }
  next()
}

export function issueCsrfToken(res: Response): string {
  const token = randomToken(32)
  res.cookie(CSRF_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    path: '/',
  })
  return token
}

/** Starts a session for the user and sets the signed session cookie. */
export async function startSession(res: Response, userId: number): Promise<void> {
  const id = randomToken(32)
  const now = Date.now()
  await db.insert(sessions).values({ id, userId, createdAt: now, expiresAt: now + SESSION_TTL_MS })
  res.cookie(SESSION_COOKIE, id, {
    signed: true,
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    path: '/',
    maxAge: SESSION_TTL_MS,
  })
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/', sameSite: 'strict', secure: config.secureCookies })
}

/** Ends sessions by id and closes their live event streams. */
export async function endSessions(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return
  await db.delete(sessions).where(inArray(sessions.id, sessionIds))
  const ended = new Set(sessionIds)
  closeStreamsWhere((sub) => ended.has(sub.sessionId))
}
