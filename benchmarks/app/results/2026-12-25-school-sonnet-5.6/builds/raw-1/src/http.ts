import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}

export function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Length in characters (code points), so that an emoji counts once. */
export function text(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== 'string') return fail(400, `${field} is required`)
  const length = [...value].length
  if (length < min || length > max) fail(400, `${field} must have ${min} to ${max} characters`)
  return value
}

export function nonBlank(value: unknown, field: string, max: number): string {
  const result = text(value, field, max)
  if (!result.trim()) fail(400, `${field} must not be blank`)
  return result
}

/** A non-negative integer given as number or decimal string. */
export function integer(value: unknown, status: number, message: string): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : fail(status, message)
}

// The spec runs a single server process, so an in-process queue makes check-then-write sequences atomic.
let queue: Promise<unknown> = Promise.resolve()
export function locked<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

export function rateLimit(max: number, windowMs: number) {
  const entries = new Map<string, { count: number, until: number }>()
  setInterval(() => {
    for (const [key, entry] of entries) if (entry.until <= Date.now()) entries.delete(key)
  }, windowMs).unref()
  return {
    /** Counts an attempt before it is checked, so that parallel requests cannot slip through. */
    take(key: string): boolean {
      let entry = entries.get(key)
      if (!entry || entry.until <= Date.now()) entries.set(key, entry = { count: 0, until: Date.now() + windowMs })
      return ++entry.count <= max
    },
    refund(key: string) {
      const entry = entries.get(key)
      if (entry) entry.count--
    },
    clear(key: string) {
      entries.delete(key)
    },
  }
}
