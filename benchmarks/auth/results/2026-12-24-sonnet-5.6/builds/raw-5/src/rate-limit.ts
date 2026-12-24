import { HttpError } from './http'

// In-memory fixed windows: correct for a single server process.
const WINDOW = 15 * 60 * 1000
const buckets = new Map<string, { count: number; resetAt: number }>()

setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key)
}, 60_000).unref()

/** Counts an attempt; returns false once the key has used up its allowance. */
export function allow(key: string, max: number): boolean {
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) buckets.set(key, (bucket = { count: 0, resetAt: now + WINDOW }))
  return ++bucket.count <= max
}

/**
 * Counts the attempt before the (slow) check, so parallel guesses cannot slip
 * through. Call the returned function on success to give the attempt back.
 */
export function attempt(key: string, max: number): () => void {
  if (!allow(key, max)) throw new HttpError(429, 'Too many attempts, try again later')
  return () => {
    const bucket = buckets.get(key)
    if (bucket && bucket.count > 0) bucket.count--
  }
}
