import type { CookieOptions, Request, RequestHandler } from 'express'
import { config } from './config'
import { randomToken, safeEqual, signCsrf } from './crypto'
import { HttpError } from './http'

export const cookieOptions: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: config.secureCookies,
  path: '/',
}
// The __Host- prefix stops subdomains from planting cookies; it requires Secure.
export const cookieName = (name: string) => (config.secureCookies ? `__Host-${name}` : name)

const CSRF_COOKIE = cookieName('csrf')

export function readCookie(req: Request, name: string): string | undefined {
  const value: unknown = (req.cookies as Record<string, unknown>)[name]
  return typeof value === 'string' && value ? value : undefined
}

/** Signed double-submit: the header must be the HMAC of the nonce in the cookie. */
export const issueCsrfToken: RequestHandler = (req, res) => {
  const nonce = readCookie(req, CSRF_COOKIE) ?? randomToken()
  res.cookie(CSRF_COOKIE, nonce, cookieOptions)
  res.json({ token: signCsrf(nonce) })
}

export const requireCsrf: RequestHandler = (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const nonce = readCookie(req, CSRF_COOKIE)
  const token = req.get('x-csrf-token')
  if (!nonce || !token || !safeEqual(token, signCsrf(nonce))) throw new HttpError(403, 'invalid CSRF token')
  next()
}
