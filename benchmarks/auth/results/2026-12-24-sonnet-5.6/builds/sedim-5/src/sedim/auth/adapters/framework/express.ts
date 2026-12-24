import express from 'express'
import { timingSafeEqual } from 'node:crypto'
import type { Request, Response, NextFunction, Router, RequestHandler } from 'express'
import { hashSessionToken } from '../../core/generate-token'
import type { User } from '../types'
import type { Session } from '../../core/session'
import type { AuthConfig } from './framework-config'
import { resolveConfig } from './framework-config'
import {
  isText, PENDING_MFA_TTL_MS,
  signupWithPassword, loginWithPassword, logout, validateRequest,
  setupTotp, completeTotpLogin, completeBackupCodeLogin,
  createPasswordResetToken, confirmPasswordReset,
  listUserSessions, revokeSession,
  type AuthError, type NewSession,
} from './operations'
import { sendMail } from '../../../../mailer'

export interface AuthRouterOptions {
  /** Signup is refused for emails at these domains. Lower case. */
  blockedDomains: ReadonlySet<string>
  /** Public origin of the app, used in emailed links. Never taken from request headers. */
  appUrl: string
}

// Auth data is attached to res.locals so it doesn't require module augmentation.
// Access in route handlers: res.locals['authUser'] and res.locals['authSession']
export interface AuthLocals {
  authUser?: User
  authSession?: Session
}

type RC = ReturnType<typeof resolveConfig>

const PENDING_COOKIE = 'auth_pending_mfa'

const cookieOptions = (c: RC) => ({ httpOnly: true, secure: c.secureCookies, sameSite: 'lax', path: '/' }) as const

function setSessionCookie(res: Response, token: string, expiresAt: Date, c: RC): void {
  res.cookie(c.cookieName, token, { ...cookieOptions(c), expires: expiresAt })
}

function clearSessionCookie(res: Response, c: RC): void {
  res.clearCookie(c.cookieName, cookieOptions(c))
}

function getCookie(req: Request, name: string): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' ? value : null
}

/** The request body, or an empty object when there is none. */
const body = (req: Request) => (req.body ?? {}) as Record<string, string>

const locals = (res: Response) => res.locals as Required<AuthLocals>

const publicUser = ({ id, email }: User) => ({ id, email })

const ERRORS: Record<AuthError, [number, string]> = {
  'invalid-credentials': [401, 'Invalid email or password'],
  'invalid-email': [400, 'Invalid email address'],
  'invalid-password': [400, 'Password must be 8 to 1024 characters'],
  'email-taken': [409, 'Email is already registered'],
  'email-domain-blocked': [403, 'Email domain is not allowed'],
  'invite-invalid': [403, 'Invalid invite code'],
  'token-invalid': [400, 'Invalid or expired token'],
  'totp-invalid': [401, 'Invalid code'],
  'totp-already-enabled': [409, 'Two-factor is already on'],
  'backup-code-invalid': [401, 'Invalid code'],
  'rate-limited': [429, 'Too many attempts, try again later'],
}

function sendError(res: Response, error: AuthError): void {
  const [status, message] = ERRORS[error]
  res.status(status).json({ error: message })
}

/** Rejects a POST, PUT, PATCH or DELETE whose x-csrf-token header does not match the cookie. */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const cookie = Buffer.from(getCookie(req, 'csrf_token') ?? '')
    const header = Buffer.from(req.get('x-csrf-token') ?? '')
    if (cookie.length === 0 || cookie.length !== header.length || !timingSafeEqual(cookie, header)) {
      res.status(403).json({ error: 'Invalid CSRF token' }); return
    }
  }
  next()
}

/**
 * Reads and validates the session, and attaches it to res.locals.
 * Does not reject unauthenticated requests.
 */
export function createSessionMiddleware(config: AuthConfig): RequestHandler {
  const rc = resolveConfig(config)
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = getCookie(req, rc.cookieName)
    const result = await validateRequest(rc.db, token)
    if (result) {
      res.locals['authUser'] = result.user
      res.locals['authSession'] = result.session
      // keeps the cookie's expiry in step when the session is extended
      setSessionCookie(res, token!, result.session.expiresAt, rc)
    }
    next()
  }
}

/** Rejects unauthenticated requests with 401. Mount after createSessionMiddleware. */
export function requireAuth(_req: Request, res: Response, next: NextFunction): void {
  if (!res.locals['authUser']) { res.status(401).json({ error: 'Unauthorized' }); return }
  next()
}
export { requireAuth as expressRequireAuth }

/**
 * Creates an Express Router with all auth routes.
 * Needs express.json() and cookie-parser mounted before it.
 */
export function createExpressAuthRouter(config: AuthConfig, options: AuthRouterOptions): Router {
  const router: Router = express.Router()
  const rc = resolveConfig(config)
  const signedIn = [createSessionMiddleware(config), requireAuth]

  const logIn = (res: Response, started: NewSession, status = 200) => {
    res.clearCookie(PENDING_COOKIE, cookieOptions(rc))
    setSessionCookie(res, started.token, started.session.expiresAt, rc)
    res.status(status).json({ user: publicUser(started.user) })
  }
  const endCurrentSession = async (req: Request) => {
    const token = getCookie(req, rc.cookieName)
    if (token) await logout(rc.db, hashSessionToken(token))
  }

  router.use(csrfGuard)

  router.get('/csrf-token', (req, res) => {
    // reused if present, so that a second tab does not invalidate the first one's token
    const existing = getCookie(req, 'csrf_token')
    const token = existing && /^[A-Za-z0-9_-]{43}$/.test(existing)
      ? existing
      : Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    res.cookie('csrf_token', token, { ...cookieOptions(rc), sameSite: 'strict', maxAge: 86400 * 1000 })
    res.set('Cache-Control', 'no-store').json({ token })
  })

  router.post('/signup', async (req, res) => {
    const { email, password, inviteCode } = body(req)
    if (!isText(email, password, inviteCode)) {
      res.status(400).json({ error: 'email, password and inviteCode are required' }); return
    }
    const input = { email: email!, password: password!, inviteCode: inviteCode! }
    const r = await signupWithPassword(rc.db, req.ip ?? 'unknown', input, options.blockedDomains)
    if (!r.ok) { sendError(res, r.error); return }
    await endCurrentSession(req)
    logIn(res, r.data, 201)
  })

  router.post('/login', async (req, res) => {
    const { email, password } = body(req)
    if (!isText(email, password)) { sendError(res, 'invalid-credentials'); return }
    const r = await loginWithPassword(rc.db, req.ip ?? 'unknown', email!, password!)
    if (!r.ok) { sendError(res, r.error); return }
    await endCurrentSession(req)
    if (r.data.needsTotp) {
      clearSessionCookie(res, rc)
      res.cookie(PENDING_COOKIE, r.data.pendingToken, { ...cookieOptions(rc), maxAge: PENDING_MFA_TTL_MS })
      res.json({ requiresTotp: true })
      return
    }
    logIn(res, r.data)
  })

  router.post('/totp/verify', async (req, res) => {
    const pending = getCookie(req, PENDING_COOKIE)
    const { code } = body(req)
    if (!pending || !isText(code)) { sendError(res, 'totp-invalid'); return }
    const r = await completeTotpLogin(rc.db, rc.secret, pending, code!)
    if (!r.ok) { sendError(res, r.error); return }
    logIn(res, r.data)
  })

  router.post('/totp/backup', async (req, res) => {
    const pending = getCookie(req, PENDING_COOKIE)
    const { code } = body(req)
    if (!pending || !isText(code)) { sendError(res, 'backup-code-invalid'); return }
    const r = await completeBackupCodeLogin(rc.db, pending, code!)
    if (!r.ok) { sendError(res, r.error); return }
    logIn(res, r.data)
  })

  router.post('/totp/setup', signedIn, async (_req: Request, res: Response) => {
    const r = await setupTotp(rc.db, locals(res).authUser.id, rc.secret)
    if (!r.ok) { sendError(res, r.error); return }
    res.set('Cache-Control', 'no-store').json(r.data)
  })

  router.post('/logout', async (req, res) => {
    await endCurrentSession(req)
    clearSessionCookie(res, rc)
    res.clearCookie(PENDING_COOKIE, cookieOptions(rc))
    res.json({ ok: true })
  })

  router.get('/session', signedIn, (_req: Request, res: Response) => {
    res.json({ user: publicUser(locals(res).authUser) })
  })

  router.get('/sessions', signedIn, async (_req: Request, res: Response) => {
    res.json({ sessions: await listUserSessions(rc.db, locals(res).authUser.id) })
  })

  router.post('/sessions/revoke', signedIn, async (req: Request, res: Response) => {
    const { authUser, authSession } = locals(res)
    const { sessionId } = body(req)
    if (!isText(sessionId)) { res.status(400).json({ error: 'sessionId is required' }); return }
    await revokeSession(rc.db, authUser.id, sessionId!)
    if (sessionId === authSession.id) {
      res.removeHeader('Set-Cookie') // drop the refresh the session middleware added
      clearSessionCookie(res, rc)
    }
    res.json({ ok: true })
  })

  router.post('/password-reset/request', async (req, res) => {
    const { email } = body(req)
    if (!isText(email)) { res.status(400).json({ error: 'email is required' }); return }
    const reset = await createPasswordResetToken(rc.db, email!)
    if (reset) {
      const link = `${options.appUrl}${rc.basePath}/password-reset/confirm?token=${reset.token}`
      try {
        sendMail({ to: reset.email, subject: 'Reset your password', text: `Reset your password within 1 hour: ${link}` })
      } catch (error) {
        console.error(error) // answering differently would reveal that the account exists
      }
    }
    res.json({ ok: true })
  })

  router.post('/password-reset/confirm', async (req, res) => {
    const { token, password } = body(req)
    if (!isText(token, password)) { res.status(400).json({ error: 'token and password are required' }); return }
    const r = await confirmPasswordReset(rc.db, token!, password!)
    if (!r.ok) { sendError(res, r.error); return }
    clearSessionCookie(res, rc)
    res.json({ ok: true })
  })

  return router
}
