// In-memory fixed-window limiter. Counts are per process and reset on restart.
//
// An attempt is counted when it is taken, before any slow work, so that requests sent
// all at once cannot slip past the limit together.

export function createRateLimiter(maxAttempts: number, windowMs: number) {
  const entries = new Map<string, { count: number; resetAt: number }>()

  return {
    /** Counts one attempt. False if the key has none left in this window. */
    take(key: string): boolean {
      const now = Date.now()
      if (entries.size >= 10_000) {
        for (const [k, e] of entries) if (e.resetAt <= now) entries.delete(k)
      }
      const entry = entries.get(key)
      if (!entry || entry.resetAt <= now) {
        entries.set(key, { count: 1, resetAt: now + windowMs })
        return true
      }
      if (entry.count >= maxAttempts) return false
      entry.count++
      return true
    },
    /** Gives back one attempt that turned out to be legitimate. */
    refund(key: string): void {
      const entry = entries.get(key)
      if (entry && entry.count > 0) entry.count--
    },
    clear(key: string): void {
      entries.delete(key)
    },
  }
}
