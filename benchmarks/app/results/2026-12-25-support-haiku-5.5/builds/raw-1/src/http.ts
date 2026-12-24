import type { Response } from 'express'

export function fail(res: Response, status: number, error: string): void {
  res.status(status).json({ error })
}

export function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const cause = err.cause instanceof Error ? err.cause.message : String(err.cause ?? '')
  return /UNIQUE constraint failed/i.test(`${err.message} ${cause}`)
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Lowercased, trimmed email, or null when it is not a usable address. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && EMAIL.test(email) ? email : null
}

export function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 200
}
