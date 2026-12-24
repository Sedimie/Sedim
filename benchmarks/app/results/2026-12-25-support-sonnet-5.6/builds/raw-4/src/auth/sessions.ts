import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { closeStreams } from '../chat/events'
import { db } from '../db/index'
import { resetTokens, sessions, users } from '../db/schema'
import { env } from '../env'
import { HttpError } from '../http'
import { hashToken, randomToken } from './crypto'

const COOKIE = 'sid'
const LIFETIME = 30 * 24 * 3600_000
const PENDING_LIFETIME = 5 * 60_000

export const cookieOptions: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: env.secureCookies, path: '/' }

export type User = typeof users.$inferSelect

export async function findSession(req: Request, pendingTotp = false) {
  const token: unknown = req.cookies?.[COOKIE]
  if (typeof token !== 'string') return null
  const [row] = await db.select({ session: sessions, user: users }).from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hashToken(token)), eq(sessions.pendingTotp, pendingTotp), gt(sessions.expiresAt, Date.now())))
  return row ?? null
}

export async function requireSession(req: Request, pendingTotp = false) {
  const found = await findSession(req, pendingTotp)
  if (!found) throw new HttpError(401, 'Not logged in')
  return found
}

/** Ends whatever session the request carries and issues a fresh one. Call inside `exclusive`. */
export async function startSession(req: Request, res: Response, userId: string, pendingTotp = false): Promise<void> {
  await endSession(req)
  const token = randomToken()
  const maxAge = pendingTotp ? PENDING_LIFETIME : LIFETIME
  await db.insert(sessions).values({
    id: randomUUID(), tokenHash: hashToken(token), userId, pendingTotp,
    createdAt: Date.now(), expiresAt: Date.now() + maxAge,
  })
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge })
}

export async function endSession(req: Request): Promise<void> {
  const token: unknown = req.cookies?.[COOKIE]
  if (typeof token !== 'string') return
  const gone = await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token))).returning({ id: sessions.id })
  for (const { id } of gone) closeStreams((stream) => stream.sessionId === id)
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE, cookieOptions)
}

export async function purgeExpired(): Promise<void> {
  const gone = await db.delete(sessions).where(lte(sessions.expiresAt, Date.now())).returning({ id: sessions.id })
  const ids = new Set(gone.map((s) => s.id))
  closeStreams((stream) => ids.has(stream.sessionId))
  await db.delete(resetTokens).where(lte(resetTokens.expiresAt, Date.now()))
}
