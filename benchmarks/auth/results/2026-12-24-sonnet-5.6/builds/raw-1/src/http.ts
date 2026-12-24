import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** A required, non-empty string field of the JSON body. */
export function field(req: Request, name: string, maxLength = 1024): string {
  const value: unknown = (req.body as Record<string, unknown> | undefined)?.[name]
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new HttpError(400, `invalid ${name}`)
  }
  return value
}

export function newPassword(req: Request): string {
  const password = field(req, 'password')
  if (password.length < 8) throw new HttpError(400, 'password must be at least 8 characters')
  return password
}
