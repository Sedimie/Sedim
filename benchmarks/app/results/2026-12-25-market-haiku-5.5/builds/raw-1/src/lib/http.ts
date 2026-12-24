import type { Request } from 'express'

/** An error with an HTTP status. The error handler turns it into `{ "error": message }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function bad(message: string): never {
  throw new HttpError(400, message)
}

/** The JSON body as a plain object. Anything else (no body, arrays, scalars) becomes {}. */
export function bodyOf(req: Request): Record<string, unknown> {
  const body: unknown = req.body
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

/** Parses a positive integer route parameter. Returns null when it is not one. */
export function parseId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export function idOrNotFound(raw: unknown, what: string): number {
  const id = parseId(raw)
  if (id === null) throw new HttpError(404, `${what} not found`)
  return id
}

export function nowIso(): string {
  return new Date().toISOString()
}
