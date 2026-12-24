import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from './config'
import { db } from './db/index'
import { sessions, users } from './db/schema'
import { closeStreams } from './events'
import { randomToken, sha256 } from './lib/crypto'
import { HttpError } from './lib/http'

const COOKIE = 'session'
const SESSION_MS = 30 * 24 * 60 * 60_000
const PENDING_MS = 5 * 60_000

export const cookieOptions = (req: Request): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: req.secure || process.env['NODE_ENV'] === 'production',
  path: '/',
})

export type User = typeof users.$inferSelect
export type Session = typeof sessions.$inferSelect

export const isTeam = (email: string) => email.slice(email.lastIndexOf('@') + 1) === config.teamDomain

export async function findSession(req: Request): Promise<{ session: Session; user: User } | null> {
  const token: unknown = req.cookies?.[COOKIE]
  if (typeof token !== 'string' || !token) return null
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, Date.now())))
  return row ?? null
}

/** A fully logged-in user, or 401. */
export async function requireUser(req: Request) {
  const found = await findSession(req)
  if (!found || found.session.pending) throw new HttpError(401, 'Not logged in')
  return found
}

export async function endSession(session: Pick<Session, 'id' | 'userId'>): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.id, session.id), eq(sessions.userId, session.userId)))
  closeStreams(session.userId, session.id)
}

/** Replaces whatever session the client had with a fresh token. */
export async function startSession(req: Request, res: Response, userId: string, pending = false): Promise<void> {
  const old = await findSession(req)
  if (old) await endSession(old.session)
  await db.delete(sessions).where(lte(sessions.expiresAt, Date.now()))

  const token = randomToken()
  const now = Date.now()
  const lifetime = pending ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: sha256(token),
    userId,
    pending,
    createdAt: now,
    expiresAt: now + lifetime,
  })
  res.cookie(COOKIE, token, { ...cookieOptions(req), maxAge: lifetime })
}

export const clearSessionCookie = (req: Request, res: Response) => void res.clearCookie(COOKIE, cookieOptions(req))
