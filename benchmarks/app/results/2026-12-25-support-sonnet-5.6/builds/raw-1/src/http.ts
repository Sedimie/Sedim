import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function fail(status: number, message: string): never {
  throw new HttpError(status, message)
}

export function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Length in characters, not UTF-16 units. */
export const length = (value: string): number => [...value].length

/**
 * There is one server process, so this makes read-then-write steps atomic
 * and keeps events in the order of the writes.
 */
let tail: Promise<unknown> = Promise.resolve()
export function locked<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work)
  tail = result.catch(() => {})
  return result
}

const buckets = new Map<string, { count: number; resetAt: number }>()

/** Counts one attempt; false when the limit for this window is used up. */
export function allow(key: string, limit: number, windowMs = 15 * 60_000): boolean {
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= Date.now()) {
    bucket = { count: 0, resetAt: Date.now() + windowMs }
    buckets.set(key, bucket)
  }
  return ++bucket.count <= limit
}

export function limit(key: string, max: number, windowMs?: number): void {
  if (!allow(key, max, windowMs)) fail(429, 'Too many attempts. Try again later.')
}

/** Takes back an attempt that succeeded, so only failures add up. */
export function refund(key: string): void {
  const bucket = buckets.get(key)
  if (bucket) bucket.count--
}

export function forget(prefix: string): void {
  for (const key of buckets.keys()) if (key.startsWith(prefix)) buckets.delete(key)
}

setInterval(() => {
  for (const [key, bucket] of buckets) if (bucket.resetAt <= Date.now()) buckets.delete(key)
}, 60_000).unref()
