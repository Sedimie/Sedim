import type { Request, RequestHandler, Response } from 'express'

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

export function fail(status: number, message: string): never {
  throw new HttpError(status, message)
}

// Serialize database operations in this single process. Streaming responses
// release the queue as soon as their subscription is registered.
let pending = Promise.resolve()
export function route(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    const operation = pending.then(() => handler(req, res))
    pending = operation.then(() => {}, () => {})
    return operation.catch(next)
  }
}

export function emailAddress(value: unknown) {
  if (typeof value !== 'string') return undefined
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined
}

export function isTeam(email: string) {
  return email.split('@').at(-1) === process.env.TEAM_DOMAIN?.trim().toLowerCase()
}

export const ok = (res: Response) => res.json({})
