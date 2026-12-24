import { HttpError } from '../http'

const WINDOW = 15 * 60_000
const hits = new Map<string, { count: number; resetAt: number }>()

setInterval(() => {
  for (const [key, entry] of hits) if (entry.resetAt <= Date.now()) hits.delete(key)
}, 60_000).unref()

/** Counts an attempt; false once the limit for the window is used up. */
export function allow(key: string, limit: number): boolean {
  let entry = hits.get(key)
  if (!entry || entry.resetAt <= Date.now()) hits.set(key, (entry = { count: 0, resetAt: Date.now() + WINDOW }))
  return ++entry.count <= limit
}

/** Call before checking a secret, so that parallel guesses are counted too. */
export function attempt(key: string, limit: number): void {
  if (!allow(key, limit)) throw new HttpError(429, 'Too many attempts, try again later')
}

/** A successful attempt does not count against the limit. */
export function refund(key: string): void {
  const entry = hits.get(key)
  if (entry) entry.count--
}

export const clear = (key: string) => void hits.delete(key)
