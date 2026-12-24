export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}

/** The JSON body as an object; anything else counts as empty. */
export function body(req: { body?: unknown }): Record<string, unknown> {
  const value = req.body
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Length in characters (code points), not UTF-16 units. */
export const length = (text: string) => [...text].length

// In memory: there is one server process.
const windows = new Map<string, { count: number; resetAt: number }>()

/** Counts one attempt and answers 429 once there are more than `max` in the window. */
export function limit(key: string, max: number, windowMs: number): void {
  const now = Date.now()
  let entry = windows.get(key)
  if (!entry || entry.resetAt <= now) windows.set(key, (entry = { count: 0, resetAt: now + windowMs }))
  if (++entry.count > max) fail(429, 'too many attempts, try again later')
}

/** Takes back an attempt that turned out to be legitimate. */
export function refund(key: string): void {
  const entry = windows.get(key)
  if (entry && entry.count > 0) entry.count--
}

setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of windows) if (entry.resetAt <= now) windows.delete(key)
}, 60_000).unref()
