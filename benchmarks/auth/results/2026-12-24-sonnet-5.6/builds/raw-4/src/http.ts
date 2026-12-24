import type { Request } from 'express'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/** A required string field of the JSON body. */
export function field(req: Request, name: string, max = 1024): string {
  const value: unknown = (req.body as Record<string, unknown> | undefined)?.[name]
  if (typeof value !== 'string' || !value || value.length > max) throw new HttpError(400, `Invalid ${name}`)
  return value
}

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z0-9]$/

export function emailField(req: Request): string {
  const email = field(req, 'email', 254).trim().toLowerCase()
  if (!EMAIL.test(email)) throw new HttpError(400, 'Invalid email')
  return email
}

export function newPasswordField(req: Request): string {
  const password = field(req, 'password')
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters')
  return password
}
