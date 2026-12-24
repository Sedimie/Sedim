/**
 * In-memory fixed-window limiter. Counts are per process and reset on restart;
 * use a shared store before running more than one instance.
 */
export function createRateLimiter(maxAttempts: number, windowMs: number) {
  const entries = new Map<string, { count: number; resetAt: number }>()
  let nextSweep = 0

  return {
    /**
     * Counts an attempt and says whether it may go ahead. Counting happens before the
     * work, so that parallel requests cannot all pass the check.
     */
    take(key: string): boolean {
      const now = Date.now()
      if (now >= nextSweep) {
        for (const [k, e] of entries) if (now >= e.resetAt) entries.delete(k)
        nextSweep = now + windowMs
      }
      let entry = entries.get(key)
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs }
        entries.set(key, entry)
      }
      if (entry.count >= maxAttempts) return false
      entry.count++
      return true
    },
    /** Takes back one attempt that turned out to be legitimate. */
    refund(key: string): void {
      const entry = entries.get(key)
      if (entry && entry.count > 0) entry.count--
    },
    clear(key: string): void {
      entries.delete(key)
    },
  }
}
