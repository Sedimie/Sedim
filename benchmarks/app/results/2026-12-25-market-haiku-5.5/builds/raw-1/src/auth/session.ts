import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'
import { db } from '../db'
import { sessions } from '../db/schema'
import { randomToken, sha256 } from '../lib/crypto'
import { HttpError, nowIso } from '../lib/http'

export const SESSION_COOKIE = 'kram_session'
export const CSRF_COOKIE = 'kram_csrf'

const DAY_MS = 24 * 60 * 60 * 1000
export const SESSION_TTL_MS = 30 * DAY_MS
/** A login that still needs its 2FA code. */
export const PENDING_TTL_MS = 5 * 60 * 1000
/** Wrong 2FA codes allowed on one pending login before it is dropped. */
export const MAX_2FA_ATTEMPTS = 5

export type SessionRow = typeof sessions.$inferSelect

export function cookieOptions(maxAgeMs?: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env['NODE_ENV'] === 'production',
    path: '/',
    ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
  }
}

/** Creates a session row and sets its cookie. Only the hash of the token is stored. */
export async function startSession(res: Response, userId: number, pending: boolean): Promise<string> {
  const token = randomToken()
  const id = randomUUID()
  const ttl = pending ? PENDING_TTL_MS : SESSION_TTL_MS
  await db.insert(sessions).values({
    id,
    tokenHash: sha256(token),
    userId,
    pending,
    attempts: 0,
    createdAt: nowIso(),
    expiresAt: Date.now() + ttl,
  })
  res.cookie(SESSION_COOKIE, token, cookieOptions(ttl))
  return id
}

/** The unexpired session named by the cookie, pending or not. */
export async function sessionFromCookie(req: Request): Promise<SessionRow | null> {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string' || token.length === 0) return null
  const row = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, Date.now())))
    .get()
  return row ?? null
}

/** Route middleware: 401 unless a fully signed-in session cookie is present. */
export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const session = await sessionFromCookie(req)
  if (!session || session.pending) throw new HttpError(401, 'not signed in')
  res.locals['userId'] = session.userId
  res.locals['sessionId'] = session.id
  next()
}

export function userIdOf(res: Response): number {
  return res.locals['userId'] as number
}
