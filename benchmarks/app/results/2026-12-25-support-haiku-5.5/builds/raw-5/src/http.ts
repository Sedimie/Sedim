import type { ErrorRequestHandler, Request } from 'express'
import { config } from './config'

/** An error with an HTTP status. The message is sent to the client as `{ error }`. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export function bodyOf(req: Request): Record<string, unknown> {
  const body: unknown = req.body
  return body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

export function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Trims and lowercases an email. Returns null when it is not a usable address. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const email = v.trim().toLowerCase()
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null
}

/** Team members are those whose email is at TEAM_DOMAIN. Everyone else is a guest. */
export function isTeamEmail(email: string): boolean {
  const at = email.lastIndexOf('@')
  return at > 0 && email.slice(at + 1).toLowerCase() === config.teamDomain
}

export function userDto(user: { id: number; email: string; name: string }) {
  return { id: user.id, email: user.email, name: user.name, isTeam: isTeamEmail(user.email) }
}

function errorText(e: unknown): string {
  if (e instanceof Error) {
    return e.cause instanceof Error ? `${e.message} ${e.cause.message}` : e.message
  }
  return String(e)
}

export function isUniqueError(e: unknown): boolean {
  return /UNIQUE constraint failed/i.test(errorText(e))
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  // Body parser errors (bad JSON, too large) carry a 4xx status.
  const status = (err as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'bad request' })
    return
  }
  console.error(err)
  res.status(500).json({ error: 'internal error' })
}
