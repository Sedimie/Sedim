import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, NextFunction, Request, Response } from 'express'
import { config } from './config'
import { randomToken, sha256 } from './crypto'
import { db } from './db'
import { passwordResets, pendingLogins, sessions, users } from './db/schema'
import { disconnect } from './events'
import { fail } from './http'

export const SESSION_COOKIE = 'sid'
export const cookieOptions: CookieOptions = {
  httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/',
}
const SESSION_MS = 30 * 24 * 60 * 60_000

export type User = typeof users.$inferSelect
export interface Auth { user: User; sessionId: string; expiresAt: number }

export async function readSession(req: Request): Promise<Auth | null> {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token !== 'string') return null
  const [row] = await db.select({ user: users, sessionId: sessions.id, expiresAt: sessions.expiresAt })
    .from(sessions).innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, Date.now())))
  return row ?? null
}

export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const auth = await readSession(req)
  if (!auth) fail(401, 'Not logged in')
  res.locals['auth'] = auth
  next()
}

export const authOf = (res: Response): Auth => res.locals['auth'] as Auth

export async function endSession(userId: string, sessionId: string): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
  disconnect(userId, sessionId)
}

/** Logs the client in with a fresh token, replacing any session it had. */
export async function startSession(req: Request, res: Response, userId: string): Promise<void> {
  const old = await readSession(req)
  if (old) await endSession(old.user.id, old.sessionId)
  const token = randomToken()
  const now = Date.now()
  await db.insert(sessions).values({
    id: randomUUID(), tokenHash: sha256(token), userId, createdAt: now, expiresAt: now + SESSION_MS,
  })
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_MS })
}

setInterval(() => {
  const now = Date.now()
  db.batch([
    db.delete(sessions).where(lte(sessions.expiresAt, now)),
    db.delete(pendingLogins).where(lte(pendingLogins.expiresAt, now)),
    db.delete(passwordResets).where(lte(passwordResets.expiresAt, now)),
  ]).catch((error) => console.error('Cleanup failed', error))
}, 60 * 60_000).unref()
