import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte, sql } from 'drizzle-orm'
import type { CookieOptions, Request, RequestHandler, Response } from 'express'
import { config } from './config'
import { mac, randomToken, safeEqual } from './crypto'
import { db } from './db/index'
import { sessions, users } from './db/schema'
import { HttpError } from './http'

const SESSION_MS = 7 * 24 * 60 * 60 * 1000
const PENDING_MS = 5 * 60 * 1000

// __Host- stops subdomains from planting cookies; browsers only allow it on Secure cookies.
const prefix = config.secureCookies ? '__Host-' : ''
const SESSION_COOKIE = `${prefix}session`
const CSRF_COOKIE = `${prefix}csrf`
const cookieOptions: CookieOptions = { httpOnly: true, secure: config.secureCookies, sameSite: 'lax', path: '/' }

const cookie = (req: Request, name: string): string | null => {
  const value: unknown = (req.cookies as Record<string, unknown>)[name]
  return typeof value === 'string' && value ? value : null
}

export function issueCsrfToken(req: Request, res: Response): string {
  const secret = cookie(req, CSRF_COOKIE) ?? randomToken()
  res.cookie(CSRF_COOKIE, secret, cookieOptions)
  return mac('csrf', secret)
}

export const csrfProtection: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const secret = cookie(req, CSRF_COOKIE)
  const header = req.get('x-csrf-token')
  if (!secret || !header || !safeEqual(header, mac('csrf', secret))) {
    throw new HttpError(403, 'Invalid CSRF token')
  }
  next()
}

function setSessionCookie(res: Response, token: string, maxAge: number): void {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge })
}

export async function endSession(req: Request, res: Response): Promise<void> {
  const token = cookie(req, SESSION_COOKIE)
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, mac('session', token)))
  res.clearCookie(SESSION_COOKIE, cookieOptions)
}

/**
 * Creates a session, replacing whatever the client had. Fails if the password changed
 * since it was checked, so a concurrent password reset cannot be outrun.
 */
export async function startSession(
  req: Request,
  res: Response,
  user: { id: string; passwordHash: string },
  pending: boolean,
): Promise<void> {
  const previous = cookie(req, SESSION_COOKIE)
  if (previous) await db.delete(sessions).where(eq(sessions.tokenHash, mac('session', previous)))
  const token = randomToken()
  const now = Date.now()
  const maxAge = pending ? PENDING_MS : SESSION_MS
  await db.delete(sessions).where(lte(sessions.expiresAt, now))
  const result = await db.run(sql`
    insert into ${sessions} (id, token_hash, user_id, pending, mfa, created_at, expires_at)
    select ${randomUUID()}, ${mac('session', token)}, ${users.id}, ${pending ? 1 : 0}, 0, ${now}, ${now + maxAge}
    from ${users} where ${users.id} = ${user.id} and ${users.passwordHash} = ${user.passwordHash}`)
  if (result.rowsAffected !== 1) throw new HttpError(401, 'Invalid email or password')
  setSessionCookie(res, token, maxAge)
}

/** Turns a pending session into a full one under a new token. */
export async function completeSession(res: Response, sessionId: string): Promise<void> {
  const token = randomToken()
  const now = Date.now()
  const rows = await db
    .update(sessions)
    .set({ tokenHash: mac('session', token), pending: false, mfa: true, createdAt: now, expiresAt: now + SESSION_MS })
    .where(and(eq(sessions.id, sessionId), eq(sessions.pending, true)))
    .returning({ id: sessions.id })
  if (rows.length !== 1) throw new HttpError(401, 'Not logged in')
  setSessionCookie(res, token, SESSION_MS)
}

async function lookup(req: Request, pending: boolean) {
  const token = cookie(req, SESSION_COOKIE)
  if (!token) return null
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, mac('session', token)),
        eq(sessions.pending, pending),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
  return row ?? null
}

/** The fully logged-in user, or a 401. */
export async function requireAuth(req: Request) {
  const auth = await lookup(req, false)
  if (!auth) throw new HttpError(401, 'Not logged in')
  return auth
}

/** A user who passed the password step and still owes a second factor, or a 401. */
export async function requirePending(req: Request) {
  const auth = await lookup(req, true)
  if (!auth) throw new HttpError(401, 'Not logged in')
  return auth
}
