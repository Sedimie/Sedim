import type { Request, Response, RequestHandler } from 'express'
import { db } from './db/index'
import { sessions, users } from './db/schema'
import { and, eq, gt } from 'drizzle-orm'
import { createHash, randomBytes } from 'node:crypto'

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export function fail(status: number, message: string): never {
  throw new HttpError(status, message)
}

export const randomToken = () => randomBytes(32).toString('hex')
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/' } as const

// The single server serializes handlers so authorization checks and writes cannot interleave.
let queue = Promise.resolve()
export function route(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    const job = queue.then(() => handler(req, res))
    queue = job.then(() => undefined, () => undefined)
    return job.catch(next)
  }
}

export function body(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
}

export function param(req: Request, key: string): string {
  const value = req.params[key]
  if (typeof value !== 'string') fail(400, 'Invalid parameter')
  return value
}

export function emailAddress(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const email = value.trim().toLowerCase()
  if (email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return email
}

export async function findSession(req: Request, pending = false) {
  const token = req.cookies.session
  if (typeof token !== 'string') return
  return db.select({ user: users, session: sessions }).from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, digest(token)), eq(sessions.pending, pending), gt(sessions.expires, Date.now()))).get()
}

export async function signedIn(req: Request) {
  const result = await findSession(req)
  if (!result) fail(401, 'Sign in required')
  return result
}

export const publicUser = ({ id, email }: typeof users.$inferSelect) => ({ id, email })
