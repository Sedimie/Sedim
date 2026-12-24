import type { NextFunction, Request, Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'
import { db } from '../db'
import { sessions, users } from '../db/schema'
import { config } from '../config'
import { randomToken, tokenDigest } from '../security'
import { isTeamEmail } from '../rules'

export const SESSION_COOKIE = 'sid'
export const CSRF_COOKIE = 'csrf'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PENDING_TTL_MS = 5 * 60 * 1000

export interface AuthUser {
  id: number
  email: string
  name: string
  isTeam: boolean
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
      sessionId?: string
    }
  }
}

export function toAuthUser(u: { id: number; email: string; name: string }): AuthUser {
  return { id: u.id, email: u.email, name: u.name, isTeam: isTeamEmail(u.email) }
}

function cookieOptions(maxAgeMs: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.secureCookies,
    path: '/',
    maxAge: maxAgeMs,
  }
}

/** Creates a session row and sets its cookie. Returns the session id (SHA-256 of the token). */
export async function createSession(
  res: Response,
  userId: number,
  pending: boolean,
): Promise<string> {
  const token = randomToken()
  const id = tokenDigest(token)
  const now = Date.now()
  const ttl = pending ? PENDING_TTL_MS : SESSION_TTL_MS
  await db.insert(sessions).values({
    id,
    userId,
    createdAt: now,
    expiresAt: now + ttl,
    pending,
  })
  res.cookie(SESSION_COOKIE, token, cookieOptions(ttl))
  return id
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/' })
}

/** Loads the session behind the cookie. Pending (half logged-in) sessions do not count. */
async function loadSession(req: Request, pending: boolean) {
  const token = req.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string' || token.length === 0) return null
  const id = tokenDigest(token)
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.id, id),
        eq(sessions.pending, pending),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
    .limit(1)
  return row ? { id, ...row } : null
}

/** Route guard: 401 unless a fully logged-in user. */
export async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const found = await loadSession(req, false)
    if (!found) {
      res.status(401).json({ error: 'not logged in' })
      return
    }
    req.user = toAuthUser(found.user)
    req.sessionId = found.id
    next()
  } catch (err) {
    next(err)
  }
}

/** Pending session created after the password check when two-factor is on. */
export async function loadPendingUser(req: Request) {
  const found = await loadSession(req, true)
  if (!found) return null
  return found
}

export async function deleteSession(sessionId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId))
}

export function newCsrfToken(res: Response): string {
  const token = randomToken()
  res.cookie(CSRF_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: config.secureCookies, path: '/' })
  return token
}
