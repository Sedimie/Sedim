// ── Rate limiter for auth endpoints ────────────────────────────
// Fixed-window attempt counter, in memory. It is per process and resets on
// restart. Running several instances needs a shared store instead.

export interface RateLimiter {
  /** Counts an attempt. Returns false once the key is over its limit. */
  attempt(key: string): boolean
  /** Forgets a key, or every key starting with it when `prefix` is true. */
  clear(key: string, prefix?: boolean): void
}

export function createRateLimiter(maxAttempts: number, windowMs: number): RateLimiter {
  const store = new Map<string, { count: number; resetAt: number }>()
  let nextSweep = 0

  return {
    // counting before the work is done means parallel requests cannot slip past
    attempt(key) {
      const now = Date.now()
      if (now >= nextSweep) {
        for (const [k, v] of store) if (now >= v.resetAt) store.delete(k)
        nextSweep = now + windowMs
      }
      let entry = store.get(key)
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs }
        store.set(key, entry)
      }
      return ++entry.count <= maxAttempts
    },
    clear(key, prefix = false) {
      if (!prefix) { store.delete(key); return }
      for (const k of store.keys()) if (k.startsWith(key)) store.delete(k)
    },
  }
}
