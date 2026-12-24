// ── Express routes ────────────────────────────────────────────
// Needs cookie-parser and express.json() mounted first, and csrfProtection before any POST.

import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import { randomBytes } from 'node:crypto'
import { authConfig } from './config'
import * as auth from './operations'
import { AuthError, type NewSession } from './operations'

const SESSION_COOKIE = 'auth_session'
const PENDING_COOKIE = 'auth_pending_mfa'
const CSRF_COOKIE = 'csrf_token'

const cookieOptions = { httpOnly: true, secure: authConfig.secureCookies, sameSite: 'lax', path: '/' } as const

function cookie(req: Request, name: string): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' && value !== '' ? value : null
}

/** The named body fields, each of which must be a non-empty string. */
function fields<K extends string>(req: Request, ...names: K[]): Record<K, string> {
  const body = (req.body ?? {}) as Record<string, unknown>
  for (const name of names) {
    if (typeof body[name] !== 'string' || body[name] === '') throw new AuthError(400, `${name} required`)
  }
  return body as Record<K, string>
}

/** A code for the second factor. Its routes answer 401 to anything unusable. */
function code(req: Request): string {
  const value: unknown = (req.body as Record<string, unknown> | undefined)?.['code']
  if (typeof value !== 'string' || value === '') throw new AuthError(401, 'invalid code')
  return value
}

const clientIp = (req: Request) => req.ip ?? 'unknown'

function signIn(res: Response, session: NewSession, status = 200): void {
  res.cookie(SESSION_COOKIE, session.token, { ...cookieOptions, expires: session.expiresAt })
  res.clearCookie(PENDING_COOKIE, cookieOptions)
  res.status(status).json({ user: session.user })
}

async function requireUser(req: Request, res: Response) {
  const token = cookie(req, SESSION_COOKIE)
  const current = await auth.authenticate(token)
  if (!current) throw new AuthError(401, 'not logged in')
  if (current.extended) {
    res.cookie(SESSION_COOKIE, token!, { ...cookieOptions, expires: current.expiresAt })
  }
  return current
}

/** Every POST must send back, in a header, the token that is also in the cookie. */
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const expected = cookie(req, CSRF_COOKIE)
    if (!expected || req.headers['x-csrf-token'] !== expected) {
      res.status(403).json({ error: 'csrf-invalid' })
      return
    }
  }
  next()
}

export const authRouter = express.Router()

authRouter.get('/csrf-token', (req, res) => {
  // an existing token is kept, so that other open tabs keep working
  const existing = cookie(req, CSRF_COOKIE)
  const token = existing && /^[\w-]{43}$/.test(existing) ? existing : randomBytes(32).toString('base64url')
  res.cookie(CSRF_COOKIE, token, { ...cookieOptions, sameSite: 'strict', maxAge: 24 * 60 * 60 * 1000 })
  res.json({ token })
})

authRouter.post('/signup', async (req, res) => {
  const { email, password, inviteCode } = fields(req, 'email', 'password', 'inviteCode')
  signIn(res, await auth.signup(clientIp(req), email, password, inviteCode), 201)
})

authRouter.post('/login', async (req, res) => {
  const { email, password } = fields(req, 'email', 'password')
  const result = await auth.login(clientIp(req), email, password)
  if (result.requiresTotp) {
    res.cookie(PENDING_COOKIE, result.pendingToken, { ...cookieOptions, maxAge: auth.MFA_PENDING_MS })
    res.json({ requiresTotp: true })
    return
  }
  signIn(res, result)
})

authRouter.post('/totp/verify', async (req, res) => {
  signIn(res, await auth.completeTotpLogin(cookie(req, PENDING_COOKIE), code(req)))
})

authRouter.post('/totp/backup', async (req, res) => {
  signIn(res, await auth.completeBackupLogin(cookie(req, PENDING_COOKIE), code(req)))
})

authRouter.post('/totp/setup', async (req, res) => {
  const { user } = await requireUser(req, res)
  res.json(await auth.setupTotp(user.id))
})

authRouter.post('/logout', async (req, res) => {
  const token = cookie(req, SESSION_COOKIE)
  if (token) await auth.logout(token)
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.clearCookie(PENDING_COOKIE, cookieOptions)
  res.json({ ok: true })
})

authRouter.get('/session', async (req, res) => {
  const { user } = await requireUser(req, res)
  res.json({ user })
})

authRouter.get('/sessions', async (req, res) => {
  const { user } = await requireUser(req, res)
  res.json({ sessions: await auth.listSessions(user.id) })
})

authRouter.post('/sessions/revoke', async (req, res) => {
  const current = await requireUser(req, res)
  const { sessionId } = fields(req, 'sessionId')
  const revoked = await auth.revokeSession(current.user.id, sessionId)
  if (revoked === current.sessionId) res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', async (req, res) => {
  const { email } = fields(req, 'email')
  await auth.requestPasswordReset(email)
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = fields(req, 'token', 'password')
  await auth.confirmPasswordReset(clientIp(req), token, password)
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.json({ ok: true })
})

export const inviteRouter = express.Router()

inviteRouter.post('/', async (req, res) => {
  const { user } = await requireUser(req, res)
  res.status(201).json({ code: await auth.createInvite(user) })
})

/** Turns every failure into `{ error }`. Mount last. */
export function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) { next(error); return }
  if (error instanceof AuthError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  // body-parser errors carry a 4xx status
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'invalid request' })
    return
  }
  console.error(error)
  res.status(500).json({ error: 'internal error' })
}
