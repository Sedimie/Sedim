import type { NextFunction, Request, Response } from 'express'
import { and, eq, gt, lt } from 'drizzle-orm'
import { db } from '../db'
import { sessions, users } from '../db/schema'
import { config } from '../config'
import { closeSession } from '../chat/events'
import { randomToken, safeEqualStr, sha256 } from './crypto'

export const SESSION_COOKIE = 'sid'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PENDING_TTL_MS = 5 * 60 * 1000
const MAX_PENDING_ATTEMPTS = 5

export type UserRow = typeof users.$inferSelect
export type SessionRow = typeof sessions.$inferSelect
export interface AuthContext {
  session: SessionRow
  user: UserRow
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext
    }
  }
}

function cookieOptions(maxAge?: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.isProd,
    path: '/',
    ...(maxAge !== undefined ? { maxAge } : {}),
  }
}

/** The session named by the cookie, logged in or pending. Null if absent, expired or wrong. */
export async function loadSession(req: Request): Promise<AuthContext | null> {
  const raw: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof raw !== 'string') return null
  const dot = raw.indexOf('.')
  if (dot <= 0) return null
  const id = raw.slice(0, dot)
  const secret = raw.slice(dot + 1)

  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, id), gt(sessions.expiresAt, Date.now())))
    .limit(1)
  if (!row || !safeEqualStr(row.session.tokenHash, sha256(secret))) return null
  return row
}

/** A fully logged-in session. */
export async function loadFullSession(req: Request): Promise<AuthContext | null> {
  const ctx = await loadSession(req)
  return ctx && !ctx.session.pending ? ctx : null
}

export async function requireUser(req: Request, res: Response, next: NextFunction) {
  try {
    const ctx = await loadFullSession(req)
    if (!ctx) {
      res.status(401).json({ error: 'not logged in' })
      return
    }
    req.auth = ctx
    next()
  } catch (err) {
    next(err)
  }
}

/** Starts a session for a user and replaces any session the browser already had. */
export async function startSession(
  req: Request,
  res: Response,
  userId: number,
  pending: boolean,
): Promise<void> {
  const previous = await loadSession(req)
  if (previous) await destroySession(previous.session.id)

  const now = Date.now()
  await db.delete(sessions).where(lt(sessions.expiresAt, now))

  const id = randomToken(16)
  const secret = randomToken(32)
  const ttl = pending ? PENDING_TTL_MS : SESSION_TTL_MS
  await db.insert(sessions).values({
    id,
    tokenHash: sha256(secret),
    userId,
    pending,
    attempts: 0,
    createdAt: now,
    expiresAt: now + ttl,
  })
  res.cookie(SESSION_COOKIE, `${id}.${secret}`, cookieOptions(ttl))
}

/** Turns a pending session (password and second factor both checked) into a logged-in one. */
export async function completePendingSession(ctx: AuthContext): Promise<void> {
  await db
    .update(sessions)
    .set({ pending: false, attempts: 0, expiresAt: Date.now() + SESSION_TTL_MS })
    .where(eq(sessions.id, ctx.session.id))
}

/** Counts a wrong second-factor code. After enough, the pending login is dropped. */
export async function registerPendingFailure(res: Response, ctx: AuthContext): Promise<void> {
  const attempts = ctx.session.attempts + 1
  if (attempts >= MAX_PENDING_ATTEMPTS) {
    await destroySession(ctx.session.id)
    clearSessionCookie(res)
    return
  }
  await db.update(sessions).set({ attempts }).where(eq(sessions.id, ctx.session.id))
}

export async function destroySession(id: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, id))
  closeSession(id)
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions())
}

export { cookieOptions }
