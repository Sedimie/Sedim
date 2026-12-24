/**
 * Fixed-window counters, held in memory: they suit a single server process and
 * reset on restart. Use a shared store before running several instances.
 */
const windows = new Map<string, { count: number; resetAt: number }>()
const WINDOW_MS = 15 * 60_000

/**
 * Counts an attempt and says whether it is allowed. Count before doing the work,
 * so that parallel requests cannot all slip under the limit.
 */
export function attempt(key: string, limit: number): boolean {
  const now = Date.now()
  let entry = windows.get(key)
  if (!entry || entry.resetAt <= now) windows.set(key, (entry = { count: 0, resetAt: now + WINDOW_MS }))
  return ++entry.count <= limit
}

/** Takes back one attempt that turned out to be legitimate. */
export function refund(key: string): void {
  const entry = windows.get(key)
  if (entry && entry.count > 0) entry.count--
}

export const clear = (key: string) => void windows.delete(key)

setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of windows) if (entry.resetAt <= now) windows.delete(key)
}, WINDOW_MS).unref()
