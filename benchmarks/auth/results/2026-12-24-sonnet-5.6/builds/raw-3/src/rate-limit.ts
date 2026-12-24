import { HttpError } from './http'

// In memory: counters are per process and reset on restart. Use a shared store to run several instances.
const buckets = new Map<string, { count: number; resetAt: number }>()
const WINDOW_MS = 15 * 60_000

setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key)
}, 60_000).unref()

/** Counts one attempt. Call before doing the work, so parallel requests cannot slip past. */
export function allow(key: string, max: number): boolean {
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) buckets.set(key, (bucket = { count: 0, resetAt: now + WINDOW_MS }))
  if (bucket.count >= max) return false
  bucket.count++
  return true
}

export function limit(key: string, max: number): void {
  if (!allow(key, max)) throw new HttpError(429, 'too many attempts, try again later')
}

/** Gives back an attempt that turned out to be legitimate. */
export function refund(key: string): void {
  const bucket = buckets.get(key)
  if (bucket && bucket.count > 0) bucket.count--
}

export function clearPrefix(prefix: string): void {
  for (const key of buckets.keys()) if (key.startsWith(prefix)) buckets.delete(key)
}
