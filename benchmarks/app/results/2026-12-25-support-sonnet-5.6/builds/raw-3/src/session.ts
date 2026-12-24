import { and, eq, gt, lte } from 'drizzle-orm'
import type { Request, Response } from 'express'
import { randomUUID } from 'node:crypto'
import { config } from './config'
import { mac, randomToken } from './crypto'
import { db } from './db'
import { sessions, users } from './db/schema'
import { closeSessions } from './events'
import { fail } from './http'

const SESSION_MS = 30 * 24 * 60 * 60 * 1000
const PENDING_MS = 5 * 60 * 1000

export const cookieOptions = (req: Request) => ({
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: config.production || req.secure,
  path: '/',
})

const tokenHash = (req: Request): string | null => {
  const token: unknown = req.cookies?.['sid']
  return typeof token === 'string' && token ? mac('session', token) : null
}

/** The session of this request with its user, pending or not. Call inside locked(). */
export async function findSession(req: Request) {
  const hash = tokenHash(req)
  if (!hash) return null
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hash), gt(sessions.expiresAt, Date.now())))
  return row ?? null
}

/** The logged-in user, or 401. Call inside locked(). */
export async function requireUser(req: Request) {
  const found = await findSession(req)
  if (!found || found.session.pending) return fail(401, 'not logged in')
  return found
}

/** Replaces whatever session the browser had with a new one. Call inside locked(). */
export async function startSession(req: Request, res: Response, userId: string, pending = false) {
  await endSession(req)
  await db.delete(sessions).where(lte(sessions.expiresAt, Date.now()))
  const token = randomToken()
  const now = Date.now()
  const age = pending ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: mac('session', token),
    userId,
    pending,
    createdAt: now,
    expiresAt: now + age,
  })
  res.cookie('sid', token, { ...cookieOptions(req), maxAge: age })
}

export async function endSession(req: Request): Promise<void> {
  const hash = tokenHash(req)
  if (!hash) return
  const gone = await db.delete(sessions).where(eq(sessions.tokenHash, hash)).returning({ id: sessions.id })
  closeSessions(gone.map((s) => s.id))
}
