import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function jsonBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
}

/** Characters as people count them in Unicode code points, not UTF-16 units. */
export const charCount = (value: string) => [...value].length

/**
 * Lower-cased address, or null. ASCII only: some non-ASCII letters lower-case into
 * ASCII ones, which would let a look-alike pass as the team domain.
 */
export function parseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  const valid =
    email.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email)
  return valid ? email.toLowerCase() : null
}
