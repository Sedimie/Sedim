import express from 'express'
import type { Request, Response, NextFunction, Router, RequestHandler } from 'express'
import { sendMail } from '../../../../mailer'
import type { User } from '../types'
import type { Session } from '../../core/session'
import type { AuthConfig, ResolvedAuthConfig } from './framework-config'
import { resolveConfig } from './framework-config'
import {
  isText, signupWithPassword, loginWithPassword, logout, validateRequest,
  listUserSessions, revokeSession, setupTotp, completeTotpLogin, verifyBackupCode,
  createPasswordResetToken, confirmPasswordReset, createInvite,
  type AuthError, type LoggedIn,
} from './operations'
import { readPendingMfa, signPendingMfa } from '../../core/totp-crypto'

// Auth data is attached to res.locals so it doesn't require module augmentation.
// Access in route handlers: res.locals['authUser'] and res.locals['authSession']
export interface AuthLocals {
  authUser?: User
  authSession?: Session
}

const STATUS: Record<AuthError, number> = {
  'invalid-input': 400,
  'token-invalid': 400,
  'invalid-invite': 403,
  'blocked-domain': 403,
  'email-taken': 409,
  'totp-already-enabled': 409,
  'invalid-credentials': 401,
  'totp-invalid': 401,
  'backup-code-invalid': 401,
  'rate-limited': 429,
}

function sendError(res: Response, error: AuthError): void {
  res.status(STATUS[error]).json({ error })
}

function cookie(c: ResolvedAuthConfig, sameSite: 'lax' | 'strict' = 'lax') {
  return { httpOnly: true, secure: c.secureCookies, sameSite, path: '/' } as const
}

function getCookie(req: Request, name: string): string | undefined {
  const value: unknown = req.cookies?.[name]
  return typeof value === 'string' ? value : undefined
}

/** A missing body reads as empty, so that field checks reject it. */
const body = (req: Request): Record<string, unknown> => (req.body ?? {}) as Record<string, unknown>

const publicUser = (user: User) => ({ id: user.id, email: user.email })
const authUser = (res: Response) => res.locals['authUser'] as User

/** Double-submit CSRF check for every mutating request. Needs cookie-parser. */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const cookieToken = getCookie(req, 'csrf_token')
    if (!cookieToken || cookieToken !== req.headers['x-csrf-token']) {
      res.status(403).json({ error: 'csrf-invalid' }); return
    }
  }
  next()
}

/**
 * Reads and validates the session on every request.
 * Attaches the user and session if valid. Does not reject unauthenticated requests.
 */
export function createSessionMiddleware(config: AuthConfig): RequestHandler {
  const c = resolveConfig(config)
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = getCookie(req, c.cookieName)
    const result = await validateRequest(c, token ?? null)
    if (token && result) {
      res.locals['authUser'] = result.user
      res.locals['authSession'] = result.session
      if (result.session.expiresAt > new Date(Date.now() + 1000 * 60 * 60 * 24 * 15)) {
        res.cookie(c.cookieName, token, { ...cookie(c), expires: result.session.expiresAt })
      }
    }
    next()
  }
}

/** Rejects unauthenticated requests with 401. Mount after createSessionMiddleware. */
export function requireAuth(_req: Request, res: Response, next: NextFunction): void {
  if (!res.locals['authUser']) { res.status(401).json({ error: 'unauthorized' }); return }
  next()
}
export { requireAuth as expressRequireAuth }

/** POST /invites: only the admin may create invites. */
export function createInvitesRouter(config: AuthConfig): Router {
  const router: Router = express.Router()
  const c = resolveConfig(config)

  router.post('/', createSessionMiddleware(config), requireAuth, async (_req: Request, res: Response) => {
    const user = authUser(res)
    if (user.email !== c.adminEmail) { res.status(403).json({ error: 'forbidden' }); return }
    res.status(201).json({ code: await createInvite(c, user.id) })
  })

  return router
}

/**
 * Creates an Express Router with all auth routes.
 * Mount express.json(), cookie-parser and csrfGuard before it.
 *
 *   app.set('trust proxy', 1)  // only behind a proxy: rate limits use req.ip
 */
export function createExpressAuthRouter(config: AuthConfig): Router {
  const router: Router = express.Router()
  const c = resolveConfig(config)
  const signedIn = [createSessionMiddleware(config), requireAuth]

  function logIn(res: Response, data: LoggedIn, status = 200): void {
    res.cookie(c.cookieName, data.token, { ...cookie(c), expires: data.session.expiresAt })
    res.status(status).json({ user: publicUser(data.user) })
  }

  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next() })

  router.get('/csrf-token', (_req: Request, res: Response) => {
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    res.cookie('csrf_token', token, { ...cookie(c, 'strict'), maxAge: 86400 * 1000 })
    res.status(200).json({ token })
  })

  router.post('/signup', async (req: Request, res: Response) => {
    const { email, password, inviteCode } = body(req)
    if (!isText(email, password)) { sendError(res, 'invalid-input'); return }
    if (!isText(inviteCode)) { sendError(res, 'invalid-invite'); return }
    const r = await signupWithPassword(c, req.ip ?? 'unknown', email as string, password as string, inviteCode as string)
    if (!r.ok) { sendError(res, r.error); return }
    logIn(res, r.data, 201)
  })

  router.post('/login', async (req: Request, res: Response) => {
    const { email, password } = body(req)
    if (!isText(email, password)) { sendError(res, 'invalid-credentials'); return }
    const r = await loginWithPassword(c, req.ip ?? 'unknown', email as string, password as string)
    if (!r.ok) { sendError(res, r.error); return }
    if (r.data.needsTotp) {
      res.cookie('auth_pending_mfa', signPendingMfa(r.data.userId, c.secret), { ...cookie(c), maxAge: 5 * 60 * 1000 })
      res.status(200).json({ requiresTotp: true })
      return
    }
    logIn(res, r.data)
  })

  function secondFactor(path: string, verify: typeof completeTotpLogin) {
    router.post(path, async (req: Request, res: Response) => {
      const userId = readPendingMfa(getCookie(req, 'auth_pending_mfa'), c.secret)
      const { code } = body(req)
      if (!userId || !isText(code)) { sendError(res, 'invalid-credentials'); return }
      const r = await verify(c, userId, code as string)
      if (!r.ok) { sendError(res, r.error); return }
      res.clearCookie('auth_pending_mfa', cookie(c))
      logIn(res, r.data)
    })
  }
  secondFactor('/totp/verify', completeTotpLogin)
  secondFactor('/totp/backup', verifyBackupCode)

  router.post('/totp/setup', signedIn, async (_req: Request, res: Response) => {
    const r = await setupTotp(c, authUser(res).id)
    if (!r.ok) { sendError(res, r.error); return }
    res.status(200).json(r.data)
  })

  router.post('/logout', async (req: Request, res: Response) => {
    const token = getCookie(req, c.cookieName)
    if (token) await logout(c, token)
    res.clearCookie(c.cookieName, cookie(c))
    res.clearCookie('auth_pending_mfa', cookie(c))
    res.status(200).json({ ok: true })
  })

  router.get('/session', signedIn, (_req: Request, res: Response) => {
    res.status(200).json({ user: publicUser(authUser(res)) })
  })

  router.get('/sessions', signedIn, async (_req: Request, res: Response) => {
    res.status(200).json({ sessions: await listUserSessions(c, authUser(res).id) })
  })

  router.post('/sessions/revoke', signedIn, async (req: Request, res: Response) => {
    const { sessionId } = body(req)
    if (!isText(sessionId)) { res.status(400).json({ error: 'sessionId required' }); return }
    await revokeSession(c, authUser(res).id, sessionId as string)
    res.status(200).json({ ok: true })
  })

  router.post('/password-reset/request', async (req: Request, res: Response) => {
    const { email } = body(req)
    if (!isText(email)) { res.status(400).json({ error: 'email required' }); return }
    const reset = await createPasswordResetToken(c, email as string)
    if (reset) {
      // a mail failure must not change the reply, which would reveal that the account exists
      try {
        sendMail({
          to: reset.email,
          subject: 'Reset your password',
          text: `Reset your password using this link. It expires in 1 hour.\n\n${c.appUrl}/reset-password?token=${reset.token}\n\nIf you didn't request this, ignore this email.`,
        })
      } catch (error) {
        console.error('Could not send password reset email', error)
      }
    }
    res.status(200).json({ ok: true })
  })

  router.post('/password-reset/confirm', async (req: Request, res: Response) => {
    const { token, password } = body(req)
    if (!isText(token, password)) { sendError(res, 'invalid-input'); return }
    const r = await confirmPasswordReset(c, token as string, password as string)
    if (!r.ok) { sendError(res, r.error); return }
    res.clearCookie(c.cookieName, cookie(c))
    res.status(200).json({ ok: true })
  })

  return router
}
