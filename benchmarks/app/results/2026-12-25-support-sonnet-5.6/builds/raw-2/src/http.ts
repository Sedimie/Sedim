import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}

/** The JSON body, or an empty object if there is none. */
export function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Length in characters, so that an emoji counts once. */
export const length = (text: string): number => [...text].length

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@,;<>()"\\\p{Cc}]+@[^\s@,;<>()"\\\p{Cc}]+$/u.test(email) ? email : null
}

const hits = new Map<string, { count: number; resetAt: number }>()
setInterval(() => {
  for (const [key, entry] of hits) if (entry.resetAt <= Date.now()) hits.delete(key)
}, 60_000).unref()

/** In-memory rate limit: counts one attempt and says whether it is still allowed. */
export function allow(key: string, max: number, windowMs = 15 * 60_000): boolean {
  let entry = hits.get(key)
  if (!entry || entry.resetAt <= Date.now()) hits.set(key, (entry = { count: 0, resetAt: Date.now() + windowMs }))
  return ++entry.count <= max
}

export function limit(key: string, max: number): void {
  if (!allow(key, max)) fail(429, 'Too many attempts, try again later')
}

export const forget = (key: string): void => void hits.delete(key)
