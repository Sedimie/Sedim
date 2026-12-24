import { randomUUID } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { CookieOptions, Request, Response } from 'express'
import { config } from './config'
import { randomToken, sha256 } from './crypto'
import { db } from './db/index'
import { passwordResets, sessions, users } from './db/schema'
import { HttpError } from './http'

const SESSION_MS = 30 * 24 * 60 * 60_000
const PENDING_MS = 5 * 60_000

export type User = typeof users.$inferSelect

const isSecure = (req: Request): boolean => config.production || req.secure

/** Cookie name and options; over HTTPS the __Host- prefix stops subdomains planting cookies. */
export function cookie(req: Request, name: string): { name: string; options: CookieOptions } {
  const secure = isSecure(req)
  return {
    name: secure ? `__Host-${name}` : name,
    options: { httpOnly: true, sameSite: 'lax', secure, path: '/' },
  }
}

export function readCookie(req: Request, name: string): string | null {
  const value: unknown = req.cookies?.[cookie(req, name).name]
  return typeof value === 'string' && value ? value : null
}

/** Ends whatever session the request's cookie names. */
async function destroyCurrent(req: Request): Promise<void> {
  const token = readCookie(req, 'sid')
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)))
}

export async function endSession(req: Request, res: Response): Promise<void> {
  await destroyCurrent(req)
  const { name, options } = cookie(req, 'sid')
  res.clearCookie(name, options)
}

/** Always issues a fresh token, replacing any session the client already had. */
export async function startSession(req: Request, res: Response, user: User, pending: boolean): Promise<void> {
  await destroyCurrent(req)
  const token = randomToken()
  const now = Date.now()
  const lifetime = pending ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id: randomUUID(),
    tokenHash: sha256(token),
    userId: user.id,
    passwordVersion: user.passwordVersion,
    pending,
    createdAt: now,
    expiresAt: now + lifetime,
  })
  const { name, options } = cookie(req, 'sid')
  res.cookie(name, token, { ...options, maxAge: lifetime })
}

async function find(req: Request, pending: boolean) {
  const token = readCookie(req, 'sid')
  if (!token) return null
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, and(eq(users.id, sessions.userId), eq(users.passwordVersion, sessions.passwordVersion)))
    .where(
      and(eq(sessions.tokenHash, sha256(token)), eq(sessions.pending, pending), gt(sessions.expiresAt, Date.now())),
    )
  return row ?? null
}

export async function requireUser(req: Request) {
  const found = await find(req, false)
  if (!found) throw new HttpError(401, 'not logged in')
  return found
}

export async function requirePending(req: Request) {
  const found = await find(req, true)
  if (!found) throw new HttpError(401, 'no login in progress')
  return found
}

export async function purgeExpired(): Promise<void> {
  const now = Date.now()
  await db.delete(sessions).where(lte(sessions.expiresAt, now))
  await db.delete(passwordResets).where(lte(passwordResets.expiresAt, now))
}
