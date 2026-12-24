import { HttpError } from './http'

// In memory: limits are per process and reset on restart.
const buckets = new Map<string, { count: number; resetAt: number }>()

setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key)
}, 60_000).unref()

/** Counts an attempt. Call before doing the work, so parallel requests cannot slip past. */
export function take(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(key, bucket)
  }
  return ++bucket.count <= limit
}

export function enforce(key: string, limit: number, windowMs: number): void {
  if (!take(key, limit, windowMs)) throw new HttpError(429, 'Too many attempts, try again later')
}

export function refund(key: string): void {
  const bucket = buckets.get(key)
  if (bucket && bucket.count > 0) bucket.count--
}

export function clear(key: string): void {
  buckets.delete(key)
}
