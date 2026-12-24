import type { ErrorRequestHandler } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** Every error leaves as `{ "error": string }`, without internals. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  const status: unknown = err?.status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const message = err instanceof HttpError ? err.message : 'Bad request'
    res.status(status).json({ error: message })
    return
  }
  console.error(err)
  res.status(500).json({ error: 'Internal server error' })
}
