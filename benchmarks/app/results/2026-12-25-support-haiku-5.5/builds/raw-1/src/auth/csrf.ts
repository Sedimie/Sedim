import type { NextFunction, Request, Response } from 'express'
import { hmac, randomToken, safeEqual } from '../crypto'
import { config } from '../config'
import { fail } from '../http'

const CSRF_COOKIE = 'csrf'
const NONCE = /^[A-Za-z0-9_-]{43}$/
const DAY_MS = 24 * 60 * 60 * 1000

/** The cookie holds a random nonce; the token the client echoes is an HMAC of it. */
function tokenFor(nonce: string): string {
  return hmac(`csrf:${nonce}`)
}

/** Issues (or reuses) the CSRF cookie and returns the token to send in x-csrf-token. */
export function issueCsrf(req: Request, res: Response): string {
  const existing: unknown = req.cookies?.[CSRF_COOKIE]
  const nonce = typeof existing === 'string' && NONCE.test(existing) ? existing : randomToken()
  res.cookie(CSRF_COOKIE, nonce, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    path: '/',
    maxAge: DAY_MS,
  })
  return tokenFor(nonce)
}

export function requireCsrf(req: Request, res: Response, next: NextFunction): void {
  const nonce: unknown = req.cookies?.[CSRF_COOKIE]
  const header = req.get('x-csrf-token')
  if (
    typeof nonce !== 'string' ||
    !NONCE.test(nonce) ||
    typeof header !== 'string' ||
    !safeEqual(header, tokenFor(nonce))
  ) {
    fail(res, 403, 'Missing or invalid CSRF token')
    return
  }
  next()
}
