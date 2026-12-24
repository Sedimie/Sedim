import express from 'express'
import type { Request, Response, NextFunction, Router, RequestHandler, CookieOptions } from 'express'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { sendMail } from '../../../../mailer'
import { signPendingMfa, readPendingMfa } from '../../core/totp-crypto'
import type { User } from '../types'
import type { Session } from '../../core/session'
import { resolveConfig, type AuthConfig, type ResolvedAuthConfig } from './framework-config'
import {
  isText, signup, login, logout, validateRequest, createInvite,
  setupTotp, completeTotpLogin, completeBackupLogin,
  createPasswordResetToken, confirmPasswordReset, listUserSessions, revokeSession,
  type AuthResult, type NewSession,
} from './operations'

// Auth data is attached to res.locals so it doesn't require module augmentation.
export interface AuthLocals {
  authUser?: User
  authSession?: Session
}

type RC = ResolvedAuthConfig

const PENDING_COOKIE = 'auth_pending_mfa'
const CSRF_COOKIE = 'csrf_token'

const cookieOptions = (c: RC): CookieOptions => ({ httpOnly: true, secure: c.secureCookies, sameSite: 'lax', path: '/' })

function getCookie(req: Request, name: string): string | null {
  const value = (req.cookies as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' ? value : null
}

const body = (req: Request) => (req.body ?? {}) as Record<string, string>

const publicUser = (user: User) => ({ id: user.id, email: user.email })

function sendError(res: Response, status: number, error: string): void {
  res.status(status).json({ error })
}

/** Sets the session cookie, ending whatever session the client had before. */
async function sendSession(req: Request, res: Response, c: RC, started: NewSession, status = 200): Promise<void> {
  const previous = getCookie(req, c.cookieName)
  if (previous) await logout(c, previous)
  // drops any refresh of the old cookie queued by the session middleware
  res.removeHeader('Set-Cookie')
  res.clearCookie(PENDING_COOKIE, cookieOptions(c))
  res.cookie(c.cookieName, started.token, { ...cookieOptions(c), expires: started.session.expiresAt })
  res.status(status).json({ user: publicUser(started.user) })
}

function dropSessionCookie(res: Response, c: RC): void {
  res.removeHeader('Set-Cookie')
  res.clearCookie(c.cookieName, cookieOptions(c))
}

// ── CSRF ──────────────────────────────────────────────────────
// The token is signed, so that a cookie planted by another subdomain is not accepted.

const csrfSignature = (nonce: string, c: RC) =>
  createHmac('sha256', c.secret).update(`sedim-csrf-v1:${nonce}`).digest('base64url')

function isCsrfToken(token: string, c: RC): boolean {
  const [nonce = '', signature = ''] = token.split('.')
  const given = Buffer.from(signature)
  const expected = Buffer.from(csrfSignature(nonce, c))
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export function createCsrfGuard(config: AuthConfig): RequestHandler {
  const c = resolveConfig(config)
  return (req: Request, res: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
    const token = getCookie(req, CSRF_COOKIE)
    if (!token || token !== req.headers['x-csrf-token'] || !isCsrfToken(token, c)) {
      return sendError(res, 403, 'invalid csrf token')
    }
    next()
  }
}

// ── Sessions ──────────────────────────────────────────────────

/** Attaches the user and session if the cookie is valid. Does not reject anyone. */
export function createSessionMiddleware(config: AuthConfig): RequestHandler {
  const c = resolveConfig(config)
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = getCookie(req, c.cookieName)
    const result = await validateRequest(c, token)
    if (result) {
      res.locals['authUser'] = result.user
      res.locals['authSession'] = result.session
      // keeps the cookie's expiry in step with an extended session
      res.cookie(c.cookieName, token!, { ...cookieOptions(c), expires: result.session.expiresAt })
    }
    next()
  }
}

/** Rejects unauthenticated requests with 401. Mount after createSessionMiddleware. */
export function requireAuth(_req: Request, res: Response, next: NextFunction): void {
  if (!res.locals['authUser']) return sendError(res, 401, 'not logged in')
  next()
}

const authUser = (res: Response) => res.locals['authUser'] as User

// ── Routers ───────────────────────────────────────────────────
// Mount after cookie-parser, express.json, the CSRF guard and the session middleware.

export function createExpressInviteRouter(config: AuthConfig): Router {
  const router = express.Router()
  const c = resolveConfig(config)

  router.post('/', requireAuth, async (_req, res) => {
    if (authUser(res).email !== c.adminEmail) return sendError(res, 403, 'admin only')
    res.status(201).json({ code: await createInvite(c, authUser(res).id) })
  })

  return router
}

export function createExpressAuthRouter(config: AuthConfig): Router {
  const router = express.Router()
  const c = resolveConfig(config)

  router.get('/csrf-token', (_req, res) => {
    const nonce = randomBytes(32).toString('base64url')
    const token = `${nonce}.${csrfSignature(nonce, c)}`
    res.cookie(CSRF_COOKIE, token, { ...cookieOptions(c), sameSite: 'strict', maxAge: 86_400_000 })
    res.status(200).json({ token })
  })

  router.post('/signup', async (req, res) => {
    const { email, password, inviteCode } = body(req)
    if (!isText(email, password, inviteCode)) return sendError(res, 400, 'email, password and inviteCode required')
    const r = await signup(c, req.ip ?? 'unknown', { email: email!, password: password!, inviteCode: inviteCode! })
    if (!r.ok) return sendError(res, r.status, r.error)
    await sendSession(req, res, c, r.data, 201)
  })

  router.post('/login', async (req, res) => {
    const { email, password } = body(req)
    if (!isText(email, password)) return sendError(res, 401, 'invalid email or password')
    const r = await login(c, req.ip ?? 'unknown', email!, password!)
    if (!r.ok) return sendError(res, r.status, r.error)
    if (!r.data.totp) return sendSession(req, res, c, r.data)

    // not logged in until the second factor, not even as whoever was logged in before
    const previous = getCookie(req, c.cookieName)
    if (previous) await logout(c, previous)
    dropSessionCookie(res, c)
    const { id, passwordHash } = r.data.user
    // signed over the password hash too, so that a password reset voids it
    res.cookie(PENDING_COOKIE, signPendingMfa(id, c.secret + passwordHash), { ...cookieOptions(c), maxAge: 300_000 })
    res.status(200).json({ requiresTotp: true })
  })

  async function pendingUser(req: Request): Promise<User | null> {
    const cookie = getCookie(req, PENDING_COOKIE)
    // the id is only trusted once the signature has been checked against that user's hash
    const claimed = cookie?.split('.')[2]
    const user = claimed ? await c.db.findUserById(claimed) : null
    return user && readPendingMfa(cookie!, c.secret + user.passwordHash) === user.id ? user : null
  }

  function secondFactor(complete: (c: RC, user: User, code: string) => Promise<AuthResult<NewSession>>): RequestHandler {
    return async (req, res) => {
      const { code } = body(req)
      const user = await pendingUser(req)
      if (!user || !isText(code)) return sendError(res, 401, 'invalid code')
      const r = await complete(c, user, code!)
      if (!r.ok) return sendError(res, r.status, r.error)
      await sendSession(req, res, c, r.data)
    }
  }

  router.post('/totp/verify', secondFactor(completeTotpLogin))
  router.post('/totp/backup', secondFactor(completeBackupLogin))

  router.post('/totp/setup', requireAuth, async (_req, res) => {
    const r = await setupTotp(c, authUser(res).id)
    if (!r.ok) return sendError(res, r.status, r.error)
    res.status(200).json(r.data)
  })

  router.post('/logout', async (req, res) => {
    const token = getCookie(req, c.cookieName)
    if (token) await logout(c, token)
    dropSessionCookie(res, c)
    res.clearCookie(PENDING_COOKIE, cookieOptions(c))
    res.status(200).json({ ok: true })
  })

  router.get('/session', requireAuth, (_req, res) => {
    res.status(200).json({ user: publicUser(authUser(res)) })
  })

  router.get('/sessions', requireAuth, async (_req, res) => {
    res.status(200).json({ sessions: await listUserSessions(c, authUser(res).id) })
  })

  router.post('/sessions/revoke', requireAuth, async (req, res) => {
    const { sessionId } = body(req)
    if (!isText(sessionId)) return sendError(res, 400, 'sessionId required')
    const ended = await revokeSession(c, authUser(res).id, sessionId!)
    if (ended === (res.locals['authSession'] as Session).id) dropSessionCookie(res, c)
    res.status(200).json({ ok: true })
  })

  router.post('/password-reset/request', async (req, res) => {
    const { email } = body(req)
    if (!isText(email)) return sendError(res, 400, 'email required')
    const reset = await createPasswordResetToken(c, email!)
    if (reset) {
      sendMail({
        to: reset.email,
        subject: 'Reset your password',
        text: `Reset your password with this link. It expires in 1 hour.\n\n${c.appUrl}/reset-password?token=${reset.token}\n\nIf you didn't request this, ignore this email.`,
      })
    }
    res.status(200).json({ ok: true })
  })

  router.post('/password-reset/confirm', async (req, res) => {
    const { token, password } = body(req)
    if (!isText(token, password)) return sendError(res, 400, 'token and password required')
    const r = await confirmPasswordReset(c, token!, password!)
    if (!r.ok) return sendError(res, r.status, r.error)
    res.status(200).json({ ok: true })
  })

  return router
}
