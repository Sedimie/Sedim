import { HttpError } from './http'

const WINDOW_MS = 15 * 60 * 1000
const buckets = new Map<string, { count: number; resetAt: number }>()

/**
 * Counts an attempt before the work is done, so parallel requests cannot slip
 * past the limit. Call the returned function to refund a successful attempt.
 * State is in memory: it is per process and resets on restart.
 */
export function attempt(key: string, limit: number): () => void {
  const now = Date.now()
  let bucket = buckets.get(key)
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + WINDOW_MS }
    buckets.set(key, bucket)
  }
  if (bucket.count >= limit) throw new HttpError(429, 'too many attempts, try again later')
  bucket.count++
  const counted = bucket
  return () => {
    counted.count--
  }
}

setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(key)
}, WINDOW_MS).unref()
