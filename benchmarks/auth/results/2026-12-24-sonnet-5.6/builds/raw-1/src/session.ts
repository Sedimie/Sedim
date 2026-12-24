import { and, eq, gt, lte } from 'drizzle-orm'
import type { Request, Response } from 'express'
import { randomUUID } from 'node:crypto'
import { cookieName, cookieOptions, readCookie } from './csrf'
import { randomToken, sha256 } from './crypto'
import { db } from './db/index'
import { passwordResets, sessions, users } from './db/schema'
import { HttpError } from './http'

const SESSION_MS = 7 * 24 * 60 * 60 * 1000
const PENDING_MS = 5 * 60 * 1000
const COOKIE = cookieName('session')

async function deletePresented(req: Request): Promise<void> {
  const token = readCookie(req, COOKIE)
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)))
}

/** Always a fresh token, and any session the client already held is destroyed. */
export async function startSession(
  req: Request,
  res: Response,
  user: { id: number; authVersion: number },
  pendingTotp = false,
): Promise<void> {
  await deletePresented(req)
  const token = randomToken()
  const now = Date.now()
  const lifetime = pendingTotp ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: sha256(token),
    userId: user.id,
    authVersion: user.authVersion,
    pendingTotp,
    createdAt: now,
    expiresAt: now + lifetime,
  })
  res.cookie(COOKIE, token, { ...cookieOptions, maxAge: lifetime })
}

export async function endSession(req: Request, res: Response): Promise<void> {
  await deletePresented(req)
  res.clearCookie(COOKIE, cookieOptions)
}

async function load(req: Request, pendingTotp: boolean) {
  const token = readCookie(req, COOKIE)
  if (token) {
    const [row] = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, and(eq(users.id, sessions.userId), eq(users.authVersion, sessions.authVersion)))
      .where(
        and(
          eq(sessions.tokenHash, sha256(token)),
          eq(sessions.pendingTotp, pendingTotp),
          gt(sessions.expiresAt, Date.now()),
        ),
      )
    if (row) return row
  }
  throw new HttpError(401, 'not authenticated')
}

/** A fully logged-in session, or 401. */
export const requireSession = (req: Request) => load(req, false)
/** A session that has passed the password step and awaits its second factor. */
export const requirePending = (req: Request) => load(req, true)

export async function purgeExpired(): Promise<void> {
  await db.delete(sessions).where(lte(sessions.expiresAt, Date.now()))
  await db.delete(passwordResets).where(lte(passwordResets.expiresAt, Date.now()))
}
