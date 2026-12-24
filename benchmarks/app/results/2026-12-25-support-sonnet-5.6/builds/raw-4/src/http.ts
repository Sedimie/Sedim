import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function body(req: Request): Record<string, unknown> {
  const value: unknown = req.body
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Length in characters (code points), not UTF-16 units. */
export const length = (s: string) => [...s].length

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(\.[a-z0-9-]+)*$/i

/** ASCII only, checked before lower-casing, so look-alike characters cannot fold into the team domain. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  return email.length <= 254 && EMAIL.test(email) ? email.toLowerCase() : null
}
