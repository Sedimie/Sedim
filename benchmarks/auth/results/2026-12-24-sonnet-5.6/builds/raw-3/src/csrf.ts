import type { Request, RequestHandler, Response } from 'express'
import { hmac, randomToken, safeEqual } from './crypto'
import { HttpError } from './http'
import { cookie, readCookie } from './session'

// Signed double submit: the cookie holds a random nonce, the token is its HMAC. Another site can
// neither read the token nor make one for a cookie it chose.
export function issueCsrfToken(req: Request, res: Response): void {
  const nonce = readCookie(req, 'csrf') ?? randomToken()
  const { name, options } = cookie(req, 'csrf')
  res.cookie(name, nonce, options)
  res.json({ token: hmac('csrf', nonce) })
}

export const csrfProtection: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const nonce = readCookie(req, 'csrf')
  const token = req.get('x-csrf-token')
  if (!nonce || !token || !safeEqual(token, hmac('csrf', nonce))) {
    throw new HttpError(403, 'invalid CSRF token')
  }
  next()
}
