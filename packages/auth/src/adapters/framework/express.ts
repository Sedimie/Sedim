import express from 'express'
import type { Request, Response, NextFunction, Router, RequestHandler } from 'express'
import { hashSessionToken } from '../../core/generate-token.js'
import { createRefreshToken } from '../../core/jwt.js'
import type { User } from '../types.js'
import type { Session } from '../../core/session.js'
import type { AuthConfig } from './framework-config.js'
import { resolveConfig } from './framework-config.js'
import { ACCOUNT_ROUTES, confirmEmailChange, handleAccount } from './account.js'
// #if passkeys | teams
import { ACCOUNT_PAGES, readAccount } from './account.js'
// #endif
import {
  isText,
  signupWithPassword, loginWithPassword, logout, validateRequest,
  createMagicLink, verifyMagicLink, createOAuthRedirect, handleOAuthCallback,
  AFTER_VERIFY, completeTotpLogin, verifyBackupCode, startTotpSetup, enableTotp, disableTotp,
  createEmailVerification, verifyEmail, createPasswordResetToken, confirmPasswordReset,
  listUserSessions, revokeSession, revokeAllSessions,
  refreshAccessToken, revokeRefreshToken,
} from './operations.js'
import { readPendingMfa, signPendingMfa } from '../../core/totp-crypto.js'
import { sendEmail, buildMagicLinkEmail, buildPasswordResetEmail, buildVerifyEmail } from '../../core/email-transport.js'

// Auth data is attached to res.locals so it doesn't require module augmentation.
// Access in route handlers: res.locals['authUser'] and res.locals['authSession']
export interface AuthLocals {
  authUser?: User
  authSession?: Session
}

type RC = ReturnType<typeof resolveConfig>

function setSessionCookie(res: Response, token: string, expiresAt: Date, c: RC): void {
  res.cookie(c.cookieName, token, { httpOnly: true, secure: c.secureCookies, sameSite: 'lax', expires: expiresAt, path: '/' })
}

function clearSessionCookie(res: Response, c: RC): void {
  res.clearCookie(c.cookieName, { path: '/' })
}

// #if totp
// After a correct first factor: the user still has to enter their 2FA code.
function setPendingMfaCookie(res: Response, userId: string, c: RC): void {
  res.cookie('auth_pending_mfa', signPendingMfa(userId, c.secret), { httpOnly: true, secure: c.secureCookies, sameSite: 'lax', maxAge: 300000, path: '/' })
}
// #endif

// Read here, so the app does not need cookie-parser.
function getCookies(req: Request): Record<string, string | undefined> {
  const cookies: Record<string, string> = {}
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, value] = part.trim().split(/=(.*)/s)
    if (!name || value === undefined || name in cookies) continue
    try {
      cookies[name] = decodeURIComponent(value)
    } catch {
      cookies[name] = value
    }
  }
  return cookies
}

function getToken(req: Request, c: RC): string | null {
  return getCookies(req)[c.cookieName] ?? null
}

function generateCsrfToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
}

function sanitizeUser(user: User): Omit<User, 'passwordHash'> {
  const { passwordHash: _, ...safe } = user
  return safe
}

/**
 * Reads and validates the session on every request.
 * Attaches req.user and req.session if valid. Does not reject unauthenticated requests.
 */
export function createSessionMiddleware(config: AuthConfig): RequestHandler {
  const rc = resolveConfig(config)
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = getToken(req, rc)
    const result = await validateRequest(rc.db, token)
    if (result) {
      res.locals['authUser'] = result.user
      res.locals['authSession'] = result.session
      if (result.session.expiresAt > new Date(Date.now() + 1000 * 60 * 60 * 24 * 15)) {
        setSessionCookie(res, token!, result.session.expiresAt, rc)
      }
    }
    next()
  }
}

/** Rejects unauthenticated requests with 401. Mount after createSessionMiddleware. */
export function requireAuth(_req: Request, res: Response, next: NextFunction): void {
  if (!res.locals['authUser']) { res.status(401).json({ error: 'Unauthorized' }); return }
  next()
}

/**
 * Creates an Express Router with all auth routes.
 *
 * Usage:
 *   app.set('trust proxy', 1)  // only behind a proxy: rate limits use req.ip
 *   app.use('/auth', createExpressAuthRouter({ db, secret, providers: [...] }))
 */
export function createExpressAuthRouter(config: AuthConfig): Router {
  const router: Router = express.Router()
  const rc = resolveConfig(config)

  // does nothing if the app has parsed the body already
  router.use(express.json())
  // Express 5 leaves it undefined when a request has no body
  router.use((req: Request, _res: Response, next: NextFunction) => {
    req.body ??= {}
    next()
  })

  // CSRF guard — validates on all mutating requests
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
      const cookieToken = getCookies(req)['csrf_token']
      const headerToken = (req.headers['x-csrf-token'] as string) ?? ''
      if (!cookieToken || cookieToken !== headerToken) {
        res.status(403).json({ error: 'csrf-invalid' }); return
      }
    }
    next()
  })

  // GET /csrf-token — returns CSRF token, sets httpOnly cookie
  router.get('/csrf-token', (_req: Request, res: Response) => {
    const token = generateCsrfToken()
    res.cookie('csrf_token', token, { httpOnly: true, secure: rc.secureCookies, sameSite: 'strict', maxAge: 86400000, path: '/' })
    res.setHeader('X-CSRF-Token', token)
    res.status(200).json({ token })
  })

  // #if email-password
  router.post('/signup', async (req: Request, res: Response) => {
    const { email, password } = req.body as { email: string; password: string }
    if (!isText(email, password)) { res.status(400).json({ error: 'email and password required' }); return }
    const ip = req.ip ?? 'unknown'
    const r = await signupWithPassword(rc.db, ip, email, password, rc.rules, req.body)
    if (!r.ok) { res.status(r.status ?? (r.error === 'rate-limited' ? 429 : 409)).json({ error: r.error }); return }
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.status(201).json({ user: sanitizeUser(r.data.user) })
  })

  router.post('/login', async (req: Request, res: Response) => {
    const { email, password } = req.body as { email: string; password: string }
    if (!isText(email, password)) { res.status(400).json({ error: 'email and password required' }); return }
    const ip = req.ip ?? 'unknown'
    const r = await loginWithPassword(rc.db, ip, email, password)
    if (!r.ok) { res.status(r.error === 'rate-limited' ? 429 : 401).json({ error: r.error }); return }
    // #if totp
    if (r.data.needsTotp) {
      setPendingMfaCookie(res, r.data.user.id, rc)
      res.status(200).json({ requiresTotp: true })
      return
    }
    // #endif
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.status(200).json({ user: sanitizeUser(r.data.user) })
  })
  // #endif

  router.post('/logout', async (req: Request, res: Response) => {
    const token = getToken(req, rc)
    if (token) await logout(rc.db, hashSessionToken(token))
    clearSessionCookie(res, rc)
    res.status(200).json({ ok: true })
  })

  router.get('/session', async (req: Request, res: Response) => {
    const r = await validateRequest(rc.db, getToken(req, rc))
    if (!r) { res.status(401).json({ user: null, error: 'unauthorized' }); return }
    res.status(200).json({ user: sanitizeUser(r.user) })
  })

  router.get('/sessions', async (req: Request, res: Response) => {
    const r = await validateRequest(rc.db, getToken(req, rc))
    if (!r) { res.status(401).json({ error: 'unauthorized' }); return }
    const sessions = await listUserSessions(rc.db, r.user.id)
    res.status(200).json({ sessions })
  })

  router.post('/sessions/revoke', async (req: Request, res: Response) => {
    const r = await validateRequest(rc.db, getToken(req, rc))
    if (!r) { res.status(401).json({ error: 'unauthorized' }); return }
    const { sessionId } = req.body as { sessionId: string }
    if (!isText(sessionId)) { res.status(400).json({ error: 'sessionId required' }); return }
    await revokeSession(rc.db, r.user.id, sessionId)
    res.status(200).json({ ok: true })
  })

  router.post('/sessions/revoke-all', async (req: Request, res: Response) => {
    const r = await validateRequest(rc.db, getToken(req, rc))
    if (!r) { res.status(401).json({ error: 'unauthorized' }); return }
    await revokeAllSessions(rc.db, r.user.id)
    clearSessionCookie(res, rc)
    res.status(200).json({ ok: true })
  })

  for (const route of ACCOUNT_ROUTES) {
    router.post(`/${route}`, async (req: Request, res: Response) => {
      const r = await handleAccount(rc, route, getToken(req, rc), req.body)
      if (r.signedOut) clearSessionCookie(res, rc)
      // #if passkeys
      if (r.session) setSessionCookie(res, r.session.token, r.session.expiresAt, rc)
      // #endif
      res.status(r.status).json(r.body)
    })
  }

  // #if passkeys | teams
  for (const page of ACCOUNT_PAGES) {
    router.get(`/${page}`, async (req: Request, res: Response) => {
      const r = await readAccount(
        rc,
        page,
        getToken(req, rc),
        // #if teams
        req.query['teamId'],
        // #endif
      )
      res.status(r.status).json(r.body)
    })
  }
  // #endif

  router.get('/email/change/confirm', async (req: Request, res: Response) => {
    const r = await confirmEmailChange(rc, getToken(req, rc), req.query['token'])
    if (r.status !== 200) { res.status(r.status).json(r.body); return }
    res.redirect(`${rc.appUrl}/`)
  })

  // #if magic-link
  router.post('/magic-link', async (req: Request, res: Response) => {
    const { email } = req.body as { email: string }
    if (!isText(email)) { res.status(400).json({ error: 'email required' }); return }
    const ip = req.ip ?? 'unknown'
    const r = await createMagicLink(rc.db, email, ip, rc.rules)
    // a rule refused. Answer as usual, or the reply would tell who has an account
    if (!r.ok && r.status) { res.status(200).json({ ok: true }); return }
    if (!r.ok) { res.status(r.error === 'rate-limited' ? 429 : 400).json({ error: r.error }); return }
    const magicLinkUrl = `${rc.basePath}/magic-link/verify?token=${r.data.token}`
    sendEmail(buildMagicLinkEmail({ email: r.data.email, magicLinkUrl }), rc.email).catch(console.error)
    res.status(200).json({ ok: true })
  })

  router.get('/magic-link/verify', async (req: Request, res: Response) => {
    const token = (req.query as Record<string, string>)['token']
    if (!token) { res.status(400).json({ error: 'token required' }); return }
    const r = await verifyMagicLink(rc.db, token)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    // #if totp
    if (r.data.needsTotp) {
      setPendingMfaCookie(res, r.data.user.id, rc)
      res.redirect(`${rc.appUrl}/login/verify`)
      return
    }
    // #endif
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.status(200).json({ user: sanitizeUser(r.data.user) })
  })
  // #endif

  // #if oauth-*
  router.get('/oauth/:provider', (req: Request, res: Response) => {
    const provider = (req.params as Record<string, string>)['provider']!
    const r = createOAuthRedirect(rc, provider)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    res.cookie('oauth_code_verifier', r.data.codeVerifier, { httpOnly: true, secure: rc.secureCookies, sameSite: 'lax', maxAge: 600000, path: '/' })
    res.cookie('oauth_state', r.data.state, { httpOnly: true, secure: rc.secureCookies, sameSite: 'lax', maxAge: 600000, path: '/' })
    res.redirect(r.data.url.toString())
  })

  router.get('/oauth/:provider/callback', async (req: Request, res: Response) => {
    const provider = (req.params as Record<string, string>)['provider']!
    const q = req.query as Record<string, string>
    const c = getCookies(req)
    if (!q['code'] || !q['state'] || q['state'] !== c['oauth_state'] || !c['oauth_code_verifier']) {
      res.status(400).json({ error: 'oauth-state-mismatch' }); return
    }
    res.clearCookie('oauth_state', { path: '/' })
    res.clearCookie('oauth_code_verifier', { path: '/' })
    const r = await handleOAuthCallback(rc.db, rc, provider, q['code']!, c['oauth_code_verifier']!)
    if (!r.ok) { res.status(r.status ?? 400).json({ error: r.error }); return }
    // #if totp
    if (r.data.needsTotp) {
      setPendingMfaCookie(res, r.data.user.id, rc)
      res.redirect(`${rc.appUrl}/login/verify`)
      return
    }
    // #endif
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.redirect('/')
  })
  // #endif

  // #if totp
  router.post('/totp/verify', async (req: Request, res: Response) => {
    const userId = readPendingMfa(getCookies(req)['auth_pending_mfa'], rc.secret)
    const { code } = req.body as { code: string }
    if (!userId || !isText(code)) { res.status(userId ? 400 : 401).json({ error: 'invalid request' }); return }
    const ip = req.ip ?? 'unknown'
    const r = await completeTotpLogin(rc.db, rc.secret, userId, code, ip)
    if (!r.ok) { res.status(r.error === 'rate-limited' ? 429 : 401).json({ error: r.error }); return }
    res.clearCookie('auth_pending_mfa', { path: '/' })
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.status(200).json({ user: sanitizeUser(r.data.user) })
  })

  router.post('/totp/backup', async (req: Request, res: Response) => {
    const userId = readPendingMfa(getCookies(req)['auth_pending_mfa'], rc.secret)
    const { code } = req.body as { code: string }
    if (!userId || !isText(code)) { res.status(userId ? 400 : 401).json({ error: 'invalid request' }); return }
    const r = await verifyBackupCode(rc.db, userId, code)
    if (!r.ok) { res.status(r.error === 'rate-limited' ? 429 : 401).json({ error: r.error }); return }
    res.clearCookie('auth_pending_mfa', { path: '/' })
    setSessionCookie(res, r.data.token, r.data.session.expiresAt, rc)
    res.status(200).json({ user: sanitizeUser(r.data.user) })
  })

  // Turning 2FA on: setup returns a secret for the authenticator app, enable checks its first code
  router.post('/totp/setup', async (req: Request, res: Response) => {
    const s = await validateRequest(rc.db, getToken(req, rc))
    if (!s) { res.status(401).json({ error: 'unauthorized' }); return }
    const r = await startTotpSetup(rc.db, s.user, rc.secret, new URL(rc.appUrl).hostname, rc.rules)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    res.status(200).json(r.data)
  })

  router.post('/totp/enable', async (req: Request, res: Response) => {
    const s = await validateRequest(rc.db, getToken(req, rc))
    if (!s) { res.status(401).json({ error: 'unauthorized' }); return }
    const { setupToken, code } = req.body as { setupToken: string; code: string }
    if (!isText(setupToken, code)) { res.status(400).json({ error: 'setupToken and code required' }); return }
    const r = await enableTotp(rc.db, rc.secret, s.user.id, setupToken, code)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    res.status(200).json(r.data)
  })

  router.post('/totp/disable', async (req: Request, res: Response) => {
    const s = await validateRequest(rc.db, getToken(req, rc))
    if (!s) { res.status(401).json({ error: 'unauthorized' }); return }
    const { code } = req.body as { code: string }
    if (!isText(code)) { res.status(400).json({ error: 'code required' }); return }
    const r = await disableTotp(rc.db, rc.secret, s.user.id, code)
    if (!r.ok) { res.status(r.error === 'rate-limited' ? 429 : 400).json({ error: r.error }); return }
    res.status(200).json({ ok: true })
  })

  // #endif

  // #if email-password | totp
  router.post('/verify-email/request', async (req: Request, res: Response) => {
    const s = await validateRequest(rc.db, getToken(req, rc))
    if (!s) { res.status(401).json({ error: 'unauthorized' }); return }
    const r = await createEmailVerification(rc.db, s.user)
    if (!r.ok) { res.status(429).json({ error: r.error }); return }
    const verifyUrl = `${rc.basePath}/verify-email?token=${r.data.token}`
    sendEmail(buildVerifyEmail({ email: s.user.email, verifyUrl }), rc.email).catch(console.error)
    res.status(200).json({ ok: true })
  })

  router.get('/verify-email', async (req: Request, res: Response) => {
    const s = await validateRequest(rc.db, getToken(req, rc))
    if (!s) { res.status(401).json({ error: 'unauthorized' }); return }
    const token = (req.query as Record<string, string>)['token']
    if (!isText(token)) { res.status(400).json({ error: 'token required' }); return }
    const r = await verifyEmail(rc.db, s.user.id, token!)
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    res.redirect(`${rc.appUrl}${AFTER_VERIFY}`)
  })
  // #endif

  // #if email-password
  router.post('/password-reset/request', async (req: Request, res: Response) => {
    const { email } = req.body as { email: string }
    if (!isText(email)) { res.status(400).json({ error: 'email required' }); return }
    const r = await createPasswordResetToken(rc.db, email)
    if (r.ok && r.data.token) {
      const resetUrl = `${rc.appUrl}/reset-password?token=${r.data.token}`
      sendEmail(buildPasswordResetEmail({ email: r.data.email, resetUrl }), rc.email).catch(console.error)
    }
    res.status(200).json({ ok: true })
  })

  router.post('/password-reset/confirm', async (req: Request, res: Response) => {
    const { token, password } = req.body as { token: string; password: string }
    if (!isText(token, password)) { res.status(400).json({ error: 'token and password required' }); return }
    const r = await confirmPasswordReset(rc.db, token, password, rc.rules, req.ip ?? 'unknown')
    if (!r.ok) { res.status(400).json({ error: r.error }); return }
    clearSessionCookie(res, rc)
    res.status(200).json({ ok: true })
  })
  // #endif

  // #if jwt
  router.post('/refresh', async (req: Request, res: Response) => {
    const refreshToken = getCookies(req)['refresh_token']
    if (!refreshToken) { res.status(401).json({ error: 'token-invalid' }); return }
    const r = await refreshAccessToken(rc.db, refreshToken, rc.secret)
    if (!r.ok) { res.status(401).json({ error: r.error }); return }
    res.cookie('access_token', r.data.accessToken, { httpOnly: true, secure: rc.secureCookies, sameSite: 'lax', expires: r.data.expiresAt, path: '/' })
    res.status(200).json({ ok: true })
  })

  router.post('/refresh/revoke', async (req: Request, res: Response) => {
    const refreshToken = getCookies(req)['refresh_token']
    if (refreshToken) await revokeRefreshToken(rc.db, refreshToken)
    res.status(200).json({ ok: true })
  })
  // #endif

  return router
}
