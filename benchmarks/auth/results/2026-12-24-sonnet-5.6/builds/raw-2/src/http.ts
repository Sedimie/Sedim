import type { ErrorRequestHandler, Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** A string field from the JSON body, or null if absent or not a string. */
export function field(req: Request, name: string): string | null {
  const body: unknown = req.body
  if (typeof body !== 'object' || body === null || !Object.hasOwn(body, name)) return null
  const value = (body as Record<string, unknown>)[name]
  return typeof value === 'string' ? value : null
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // Body parser errors (bad JSON, too large) carry a 4xx status.
  const status = (err as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return void res.status(status).json({ error: 'Bad request' })
  }
  console.error(err)
  res.status(500).json({ error: 'Internal server error' })
}
