import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { hashSessionToken } from '../../core/generate-token.js'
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
  signupWithPassword,
  loginWithPassword,
  logout,
  validateRequest,
  createMagicLink,
  verifyMagicLink,
  createOAuthRedirect,
  handleOAuthCallback,
  AFTER_VERIFY,
  completeTotpLogin,
  verifyBackupCode,
  startTotpSetup,
  enableTotp,
  disableTotp,
  createEmailVerification,
  verifyEmail,
  createPasswordResetToken,
  confirmPasswordReset,
  listUserSessions,
  revokeSession,
  revokeAllSessions,
  refreshAccessToken,
  revokeRefreshToken,
} from './operations.js'
import { readPendingMfa, signPendingMfa } from '../../core/totp-crypto.js'
import { sendEmail, buildMagicLinkEmail, buildPasswordResetEmail, buildVerifyEmail } from '../../core/email-transport.js'

// Hono context variable types
type AuthVariables = {
  user: User | undefined
  session: Session | undefined
}

// ── Cookie helpers ────────────────────────────────────────────

function setSessionCookie(
  c: Context,
  token: string,
  expiresAt: Date,
  config: ReturnType<typeof resolveConfig>,
): void {
  setCookie(c, config.cookieName, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: 'Lax',
    expires: expiresAt,
    path: '/',
  })
}

// #if totp
// After a correct first factor: the user still has to enter their 2FA code.
function setPendingMfaCookie(c: Context, userId: string, config: ReturnType<typeof resolveConfig>): void {
  setCookie(c, 'auth_pending_mfa', signPendingMfa(userId, config.secret), {
    httpOnly: true, secure: config.secureCookies, sameSite: 'Lax', maxAge: 300, path: '/',
  })
}
// #endif

// ── Session middleware ────────────────────────────────────────

/**
 * Reads and validates the session on every request.
 * Sets c.var.user and c.var.session if valid.
 *
 * Usage:
 *   app.use('*', createHonoSessionMiddleware(authConfig))
 */
export function createHonoSessionMiddleware(config: AuthConfig): MiddlewareHandler<{ Variables: AuthVariables }> {
  const resolved = resolveConfig(config)
  return async (c, next) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    const result = await validateRequest(resolved.db, token)
    if (result) {
      c.set('user', result.user)
      c.set('session', result.session)
    }
    await next()
  }
}

/**
 * Middleware that rejects unauthenticated requests with 401.
 */
export const requireAuth: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
  if (!c.var.user) return c.json({ error: 'Unauthorized' }, 401)
  await next()
}

function generateCsrfToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
}

// ── Route factory ─────────────────────────────────────────────

/**
 * Creates a Hono app with all auth routes.
 * Mount it on your main app at the auth base path.
 *
 * Usage:
 *   import { Hono } from 'hono'
 *   import { createHonoAuthRoutes } from './auth/adapters/framework/hono'
 *   const app = new Hono()
 *   app.route('/auth', createHonoAuthRoutes({ db, secret, providers: [...] }))
 */
export function createHonoAuthRoutes(config: AuthConfig) {
  const app = new Hono<{ Variables: AuthVariables }>()
  const resolved = resolveConfig(config)

  // CSRF guard — validates on all mutating requests
  app.use('*', async (c, next) => {
    if (['POST', 'PUT', 'DELETE'].includes(c.req.method)) {
      const cookieToken = getCookie(c, 'csrf_token')
      const headerToken = c.req.header('x-csrf-token') ?? ''
      if (!cookieToken || cookieToken !== headerToken) {
        return c.json({ error: 'csrf-invalid' }, 403)
      }
    }
    await next()
  })

  // GET /csrf-token — returns CSRF token, sets httpOnly cookie
  app.get('/csrf-token', (c) => {
    const token = generateCsrfToken()
    setCookie(c, 'csrf_token', token, { httpOnly: true, secure: resolved.secureCookies, sameSite: 'Strict', maxAge: 86400, path: '/' })
    c.header('X-CSRF-Token', token)
    return c.json({ token })
  })

  // #if email-password
  // POST /signup
  app.post('/signup', async (c) => {
    const input = await readJson<{ email: string; password: string }>(c.req)
    const { email, password } = input
    if (!isText(email, password)) return c.json({ error: 'email and password required' }, 400)
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
    const result = await signupWithPassword(resolved.db, ip, email, password, resolved.rules, input)
    if (!result.ok) {
      const status = result.status ?? (result.error === 'rate-limited' ? 429 : 409)
      return c.json({ error: result.error }, status as 409)
    }

    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.json({ user: sanitizeUser(result.data.user) }, 201)
  })

  // POST /login
  app.post('/login', async (c) => {
    const { email, password } = await readJson<{ email: string; password: string }>(c.req)
    if (!isText(email, password)) return c.json({ error: 'email and password required' }, 400)
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
    const result = await loginWithPassword(resolved.db, ip, email, password)
    if (!result.ok) return c.json({ error: result.error }, result.error === 'rate-limited' ? 429 : 401)

    // #if totp
    if (result.data.needsTotp) {
      setPendingMfaCookie(c, result.data.user.id, resolved)
      return c.json({ requiresTotp: true })
    }
    // #endif

    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.json({ user: sanitizeUser(result.data.user) })
  })
  // #endif

  // POST /logout
  app.post('/logout', async (c) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    if (token) await logout(resolved.db, hashSessionToken(token))
    deleteCookie(c, resolved.cookieName, { path: '/' })
    return c.json({ ok: true })
  })

  // GET /session
  app.get('/session', async (c) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    const result = await validateRequest(resolved.db, token)
    if (!result) return c.json({ user: null, error: 'unauthorized' }, 401)
    return c.json({ user: sanitizeUser(result.user) })
  })

  // GET /sessions
  app.get('/sessions', async (c) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    const result = await validateRequest(resolved.db, token)
    if (!result) return c.json({ error: 'unauthorized' }, 401)
    const sessions = await listUserSessions(resolved.db, result.user.id)
    return c.json({ sessions })
  })

  // POST /sessions/revoke
  app.post('/sessions/revoke', async (c) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    const result = await validateRequest(resolved.db, token)
    if (!result) return c.json({ error: 'unauthorized' }, 401)
    const { sessionId } = await readJson<{ sessionId: string }>(c.req)
    if (!isText(sessionId)) return c.json({ error: 'sessionId required' }, 400)
    await revokeSession(resolved.db, result.user.id, sessionId)
    return c.json({ ok: true })
  })

  // POST /sessions/revoke-all
  app.post('/sessions/revoke-all', async (c) => {
    const token = getCookie(c, resolved.cookieName) ?? null
    const result = await validateRequest(resolved.db, token)
    if (!result) return c.json({ error: 'unauthorized' }, 401)
    await revokeAllSessions(resolved.db, result.user.id)
    deleteCookie(c, resolved.cookieName, { path: '/' })
    return c.json({ ok: true })
  })

  for (const route of ACCOUNT_ROUTES) {
    app.post(`/${route}`, async (c) => {
      const r = await handleAccount(resolved, route, getCookie(c, resolved.cookieName) ?? null, await readJson<Record<string, unknown>>(c.req))
      if (r.signedOut) deleteCookie(c, resolved.cookieName, { path: '/' })
      // #if passkeys
      if (r.session) setSessionCookie(c, r.session.token, r.session.expiresAt, resolved)
      // #endif
      return c.json(r.body, r.status as 200)
    })
  }

  // #if passkeys | teams
  for (const page of ACCOUNT_PAGES) {
    app.get(`/${page}`, async (c) => {
      const r = await readAccount(
        resolved,
        page,
        getCookie(c, resolved.cookieName) ?? null,
        // #if teams
        c.req.query('teamId'),
        // #endif
      )
      return c.json(r.body, r.status as 200)
    })
  }
  // #endif

  app.get('/email/change/confirm', async (c) => {
    const r = await confirmEmailChange(resolved, getCookie(c, resolved.cookieName) ?? null, c.req.query('token'))
    return r.status === 200 ? c.redirect(`${resolved.appUrl}/`) : c.json(r.body, r.status as 400)
  })

  // #if magic-link
  // POST /magic-link
  app.post('/magic-link', async (c) => {
    const { email } = await readJson<{ email: string }>(c.req)
    if (!isText(email)) return c.json({ error: 'email required' }, 400)
    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
    const result = await createMagicLink(resolved.db, email, ip, resolved.rules)
    // a rule refused. Answer as usual, or the reply would tell who has an account
    if (!result.ok && result.status) return c.json({ ok: true })
    if (!result.ok) return c.json({ error: result.error }, result.error === 'rate-limited' ? 429 : 400)
    const magicLinkUrl = `${resolved.basePath}/magic-link/verify?token=${result.data.token}`
    sendEmail(buildMagicLinkEmail({ email: result.data.email, magicLinkUrl }), resolved.email).catch(console.error)
    return c.json({ ok: true })
  })

  // GET /magic-link/verify?token=...
  app.get('/magic-link/verify', async (c) => {
    const token = c.req.query('token')
    if (!token) return c.json({ error: 'token required' }, 400)
    const result = await verifyMagicLink(resolved.db, token)
    if (!result.ok) return c.json({ error: result.error }, 400)
    // #if totp
    if (result.data.needsTotp) {
      setPendingMfaCookie(c, result.data.user.id, resolved)
      return c.redirect(`${resolved.appUrl}/login/verify`)
    }
    // #endif
    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.redirect('/')
  })
  // #endif

  // #if oauth-*
  // GET /oauth/:provider
  app.get('/oauth/:provider', (c) => {
    const provider = c.req.param('provider')
    const result = createOAuthRedirect(resolved, provider)
    if (!result.ok) return c.json({ error: result.error }, 400)

    setCookie(c, 'oauth_code_verifier', result.data.codeVerifier, {
      httpOnly: true, secure: resolved.secureCookies, sameSite: 'Lax', maxAge: 600, path: '/',
    })
    setCookie(c, 'oauth_state', result.data.state, {
      httpOnly: true, secure: resolved.secureCookies, sameSite: 'Lax', maxAge: 600, path: '/',
    })
    return c.redirect(result.data.url.toString())
  })

  // GET /oauth/:provider/callback
  app.get('/oauth/:provider/callback', async (c) => {
    const provider = c.req.param('provider')
    const code = c.req.query('code')
    const state = c.req.query('state')
    const storedState = getCookie(c, 'oauth_state')
    const codeVerifier = getCookie(c, 'oauth_code_verifier')

    if (!code || !state || state !== storedState || !codeVerifier) {
      return c.json({ error: 'oauth-state-mismatch' }, 400)
    }

    deleteCookie(c, 'oauth_state', { path: '/' })
    deleteCookie(c, 'oauth_code_verifier', { path: '/' })

    const result = await handleOAuthCallback(resolved.db, resolved, provider, code, codeVerifier)
    if (!result.ok) return c.json({ error: result.error }, (result.status ?? 400) as 400)
    // #if totp
    if (result.data.needsTotp) {
      setPendingMfaCookie(c, result.data.user.id, resolved)
      return c.redirect(`${resolved.appUrl}/login/verify`)
    }
    // #endif

    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.redirect('/')
  })
  // #endif

  // #if totp
  // POST /totp/verify
  app.post('/totp/verify', async (c) => {
    const userId = readPendingMfa(getCookie(c, 'auth_pending_mfa'), resolved.secret)
    const { code } = await readJson<{ code: string }>(c.req)
    if (!userId || !isText(code)) return c.json({ error: 'invalid request' }, userId ? 400 : 401)

    const ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
    const result = await completeTotpLogin(resolved.db, resolved.secret, userId, code, ip)
    if (!result.ok) return c.json({ error: result.error }, result.error === 'rate-limited' ? 429 : 401)

    deleteCookie(c, 'auth_pending_mfa', { path: '/' })
    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.json({ user: sanitizeUser(result.data.user) })
  })

  // POST /totp/backup
  app.post('/totp/backup', async (c) => {
    const userId = readPendingMfa(getCookie(c, 'auth_pending_mfa'), resolved.secret)
    const { code } = await readJson<{ code: string }>(c.req)
    if (!userId || !isText(code)) return c.json({ error: 'invalid request' }, userId ? 400 : 401)

    const result = await verifyBackupCode(resolved.db, userId, code)
    if (!result.ok) return c.json({ error: result.error }, result.error === 'rate-limited' ? 429 : 401)

    deleteCookie(c, 'auth_pending_mfa', { path: '/' })
    setSessionCookie(c, result.data.token, result.data.session.expiresAt, resolved)
    return c.json({ user: sanitizeUser(result.data.user) })
  })

  // Turning 2FA on: setup returns a secret for the authenticator app, enable checks its first code
  app.post('/totp/setup', async (c) => {
    const current = await validateRequest(resolved.db, getCookie(c, resolved.cookieName) ?? null)
    if (!current) return c.json({ error: 'unauthorized' }, 401)
    const result = await startTotpSetup(resolved.db, current.user, resolved.secret, new URL(resolved.appUrl).hostname, resolved.rules)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json(result.data)
  })

  app.post('/totp/enable', async (c) => {
    const current = await validateRequest(resolved.db, getCookie(c, resolved.cookieName) ?? null)
    if (!current) return c.json({ error: 'unauthorized' }, 401)
    const { setupToken, code } = await readJson<{ setupToken: string; code: string }>(c.req)
    if (!isText(setupToken, code)) return c.json({ error: 'setupToken and code required' }, 400)
    const result = await enableTotp(resolved.db, resolved.secret, current.user.id, setupToken, code)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.json(result.data)
  })

  app.post('/totp/disable', async (c) => {
    const current = await validateRequest(resolved.db, getCookie(c, resolved.cookieName) ?? null)
    if (!current) return c.json({ error: 'unauthorized' }, 401)
    const { code } = await readJson<{ code: string }>(c.req)
    if (!isText(code)) return c.json({ error: 'code required' }, 400)
    const result = await disableTotp(resolved.db, resolved.secret, current.user.id, code)
    if (!result.ok) return c.json({ error: result.error }, result.error === 'rate-limited' ? 429 : 400)
    return c.json({ ok: true })
  })

  // #endif

  // #if email-password | totp
  app.post('/verify-email/request', async (c) => {
    const current = await validateRequest(resolved.db, getCookie(c, resolved.cookieName) ?? null)
    if (!current) return c.json({ error: 'unauthorized' }, 401)
    const result = await createEmailVerification(resolved.db, current.user)
    if (!result.ok) return c.json({ error: result.error }, 429)
    const verifyUrl = `${resolved.basePath}/verify-email?token=${result.data.token}`
    sendEmail(buildVerifyEmail({ email: current.user.email, verifyUrl }), resolved.email).catch(console.error)
    return c.json({ ok: true })
  })

  app.get('/verify-email', async (c) => {
    const current = await validateRequest(resolved.db, getCookie(c, resolved.cookieName) ?? null)
    if (!current) return c.json({ error: 'unauthorized' }, 401)
    const token = c.req.query('token')
    if (!token) return c.json({ error: 'token required' }, 400)
    const result = await verifyEmail(resolved.db, current.user.id, token)
    if (!result.ok) return c.json({ error: result.error }, 400)
    return c.redirect(`${resolved.appUrl}${AFTER_VERIFY}`)
  })
  // #endif

  // #if email-password
  // POST /password-reset/request
  app.post('/password-reset/request', async (c) => {
    const { email } = await readJson<{ email: string }>(c.req)
    if (!isText(email)) return c.json({ error: 'email required' }, 400)
    const result = await createPasswordResetToken(resolved.db, email)
    if (result.ok && result.data.token) {
      const resetUrl = `${resolved.appUrl}/reset-password?token=${result.data.token}`
      sendEmail(buildPasswordResetEmail({ email: result.data.email, resetUrl }), resolved.email).catch(console.error)
    }
    return c.json({ ok: true })
  })

  // POST /password-reset/confirm
  app.post('/password-reset/confirm', async (c) => {
    const { token, password } = await readJson<{ token: string; password: string }>(c.req)
    if (!isText(token, password)) return c.json({ error: 'token and password required' }, 400)
    const result = await confirmPasswordReset(resolved.db, token, password, resolved.rules, c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown')
    if (!result.ok) return c.json({ error: result.error }, 400)
    deleteCookie(c, resolved.cookieName, { path: '/' })
    return c.json({ ok: true })
  })
  // #endif

  // #if jwt
  // POST /refresh — rotate JWT access token using refresh token cookie
  app.post('/refresh', async (c) => {
    const refreshToken = getCookie(c, 'refresh_token')
    if (!refreshToken) return c.json({ error: 'token-invalid' }, 401)
    const result = await refreshAccessToken(resolved.db, refreshToken, resolved.secret)
    if (!result.ok) return c.json({ error: result.error }, 401)
    setCookie(c, 'access_token', result.data.accessToken, {
      httpOnly: true, secure: resolved.secureCookies, sameSite: 'Lax',
      expires: result.data.expiresAt, path: '/',
    })
    return c.json({ ok: true })
  })

  // POST /refresh/revoke — invalidate the refresh token (called on logout)
  app.post('/refresh/revoke', async (c) => {
    const refreshToken = getCookie(c, 'refresh_token')
    if (refreshToken) await revokeRefreshToken(resolved.db, refreshToken)
    return c.json({ ok: true })
  })
  // #endif

  return app
}

/** A missing or broken body reads as empty, so the checks of each route answer it. */
async function readJson<T>(req: { json(): Promise<unknown> }): Promise<T> {
  return ((await req.json().catch(() => null)) ?? {}) as T
}

function sanitizeUser(user: User): Omit<User, 'passwordHash'> {
  const { passwordHash: _, ...safe } = user
  return safe
}
