import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from './config'
import { randomToken, sha256 } from './crypto'
import { db } from './db'
import { sessions, users } from './db/schema'
import { closeStreams } from './events'
import { fail } from './http'

const SESSION_MS = 30 * 24 * 60 * 60_000
const PENDING_MS = 5 * 60_000

export const cookieOptions: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: config.secureCookies,
  path: '/',
}

/** Ends the request's current session, if any, and starts a new one. */
export async function startSession(req: Request, res: Response, userId: string, pending = false): Promise<void> {
  await endSession(req)
  await db.delete(sessions).where(lte(sessions.expiresAt, Date.now()))
  const token = randomToken()
  const maxAge = pending ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: sha256(token),
    userId,
    pending,
    createdAt: Date.now(),
    expiresAt: Date.now() + maxAge,
  })
  res.cookie('sid', token, { ...cookieOptions, maxAge })
}

export async function findSession(req: Request, pending = false) {
  const token: unknown = req.cookies?.['sid']
  if (typeof token !== 'string') return undefined
  return db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), eq(sessions.pending, pending), gt(sessions.expiresAt, Date.now())))
    .get()
}

export async function requireSession(req: Request) {
  return (await findSession(req)) ?? fail(401, 'Not logged in')
}

export async function endSession(req: Request): Promise<void> {
  const token: unknown = req.cookies?.['sid']
  if (typeof token !== 'string') return
  const ended = await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token))).returning()
  for (const session of ended) closeStreams(session.userId, session.id)
}
