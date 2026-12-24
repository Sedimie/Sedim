import { and, eq, gt } from 'drizzle-orm'
import type { CookieOptions, Request, RequestHandler, Response } from 'express'
import { randomUUID } from 'node:crypto'
import { config } from './config'
import { csrfTokenFor, randomToken, safeEqual, sha256 } from './crypto'
import { db } from './db'
import { sessions, users } from './db/schema'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

// The __Host- prefix stops sibling subdomains from planting these cookies.
const prefix = config.secureCookies ? '__Host-' : ''
const SESSION_COOKIE = `${prefix}sid`
const CSRF_COOKIE = `${prefix}csrf`
const cookieOptions: CookieOptions = {
  httpOnly: true,
  secure: config.secureCookies,
  sameSite: 'lax',
  path: '/',
}

const SESSION_TTL = 7 * 24 * 60 * 60 * 1000
const PENDING_TTL = 5 * 60 * 1000

const cookie = (req: Request, name: string): string | undefined => {
  const value: unknown = req.cookies?.[name]
  return typeof value === 'string' && value ? value : undefined
}

/** A string field from the JSON body, or '' when missing or of another type. */
export function field(req: Request, name: string): string {
  const value: unknown = (req.body as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' ? value : ''
}

export function issueCsrfToken(req: Request, res: Response): string {
  const secret = cookie(req, CSRF_COOKIE) ?? randomToken()
  res.cookie(CSRF_COOKIE, secret, cookieOptions)
  return csrfTokenFor(secret)
}

export const requireCsrf: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const secret = cookie(req, CSRF_COOKIE)
  const token = req.get('x-csrf-token')
  if (!secret || !token || !safeEqual(token, csrfTokenFor(secret))) {
    throw new HttpError(403, 'Invalid CSRF token')
  }
  next()
}

export async function findSession(req: Request, pending = false) {
  const token = cookie(req, SESSION_COOKIE)
  if (!token) return undefined
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(
      eq(sessions.tokenHash, sha256(token)),
      eq(sessions.pendingTotp, pending),
      gt(sessions.expiresAt, Date.now()),
    ))
  return row
}

export async function requireSession(req: Request) {
  const found = await findSession(req)
  if (!found) throw new HttpError(401, 'Not logged in')
  return found
}

export async function destroySession(req: Request): Promise<void> {
  const token = cookie(req, SESSION_COOKIE)
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)))
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions)
}

/**
 * Replaces any current session with a fresh one. If passwordHash is given, the
 * session is only created while it is still the user's password, so a login
 * racing a password reset cannot outlive the reset.
 */
export async function startSession(
  req: Request,
  res: Response,
  userId: string,
  { pending = false, passwordHash }: { pending?: boolean; passwordHash?: string } = {},
): Promise<void> {
  await destroySession(req)
  const token = randomToken()
  const now = Date.now()
  const ttl = pending ? PENDING_TTL : SESSION_TTL
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: sha256(token),
    userId,
    pendingTotp: pending,
    createdAt: now,
    expiresAt: now + ttl,
  })
  // Checked after the insert: a reset either deletes this session or is seen here.
  if (passwordHash) {
    const [current] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.passwordHash, passwordHash)))
    if (!current) {
      await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)))
      throw new HttpError(401, 'Invalid email or password')
    }
  }
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: ttl })
}
