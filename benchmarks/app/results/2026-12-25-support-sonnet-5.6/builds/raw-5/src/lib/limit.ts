import { HttpError } from './http'

/** Fixed-window counters in memory, which is enough for one server process. */
const windows = new Map<string, { count: number; resetAt: number }>()

export function limit(key: string, max: number, windowMs = 15 * 60_000): void {
  const now = Date.now()
  let entry = windows.get(key)
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs }
    windows.set(key, entry)
  }
  if (++entry.count > max) throw new HttpError(429, 'Too many attempts, try again later')
}

export const clearLimit = (key: string) => void windows.delete(key)

export function refundLimit(key: string): void {
  const entry = windows.get(key)
  if (entry) entry.count--
}

setInterval(() => {
  for (const [key, entry] of windows) if (entry.resetAt <= Date.now()) windows.delete(key)
}, 60_000).unref()
