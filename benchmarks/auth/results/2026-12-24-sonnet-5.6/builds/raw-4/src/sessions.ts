import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte, sql } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from './config'
import { randomToken, sha256 } from './crypto'
import { db } from './db/index'
import { resetTokens, sessions, users } from './db/schema'
import { HttpError } from './http'

const SESSION_MS = 7 * 24 * 60 * 60_000
const PENDING_MS = 5 * 60_000

export const cookieOptions: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: config.secureCookies,
  path: '/',
}
// The __Host- prefix stops other subdomains from planting cookies; it requires Secure.
const prefix = config.secureCookies ? '__Host-' : ''
export const SESSION_COOKIE = `${prefix}session`
export const CSRF_COOKIE = `${prefix}csrf`

function tokenHash(req: Request): string | undefined {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  return typeof token === 'string' && token ? sha256(token) : undefined
}

export async function findSession(req: Request, pending = false) {
  const hash = tokenHash(req)
  if (!hash) return undefined
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hash), eq(sessions.pending, pending), gt(sessions.expiresAt, Date.now())))
  return row
}

export async function requireSession(req: Request) {
  const found = await findSession(req)
  if (!found) throw new HttpError(401, 'Not logged in')
  return found
}

export async function endSession(req: Request): Promise<void> {
  const hash = tokenHash(req)
  if (hash) await db.delete(sessions).where(eq(sessions.tokenHash, hash))
}

/**
 * Replaces whatever session the client had with a new one. Returns false if the
 * user's password or two-factor setting changed since `user` was read.
 */
export async function startSession(
  req: Request,
  res: Response,
  user: { id: string; passwordHash: string; totpSecret: string | null },
  pending: boolean,
): Promise<boolean> {
  await endSession(req)
  const token = randomToken()
  const now = Date.now()
  const life = pending ? PENDING_MS : SESSION_MS
  const result = await db.run(sql`
    INSERT INTO ${sessions} (id, token_hash, user_id, pending, created_at, expires_at)
    SELECT ${randomUUID()}, ${sha256(token)}, ${users.id}, ${pending ? 1 : 0}, ${now}, ${now + life}
    FROM ${users}
    WHERE ${users.id} = ${user.id} AND ${users.passwordHash} = ${user.passwordHash}
      AND ${users.totpSecret} IS ${user.totpSecret}
  `)
  if (result.rowsAffected === 0) return false
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: life })
  return true
}

/** Turns a pending session into a full one, under a new token. */
export async function completeSession(req: Request, res: Response): Promise<boolean> {
  const token = randomToken()
  const now = Date.now()
  const rows = await db
    .update(sessions)
    .set({ tokenHash: sha256(token), pending: false, createdAt: now, expiresAt: now + SESSION_MS })
    .where(and(eq(sessions.tokenHash, tokenHash(req) ?? ''), eq(sessions.pending, true), gt(sessions.expiresAt, now)))
    .returning({ id: sessions.id })
  if (rows.length === 0) return false
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_MS })
  return true
}

export async function purgeExpired(): Promise<void> {
  const now = Date.now()
  await db.delete(sessions).where(lte(sessions.expiresAt, now))
  await db.delete(resetTokens).where(lte(resetTokens.expiresAt, now))
}
