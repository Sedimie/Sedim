// Fastify types are type-only imports — fastify lives in the user's project.
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify'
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

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: User
    authSession?: Session
  }
}

type RC = ReturnType<typeof resolveConfig>

// Cookies are read and written here, so the app does not need @fastify/cookie.
function getCookie(req: FastifyRequest, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, value] = part.trim().split(/=(.*)/s)
    if (key !== name || !value) continue
    try {
      return decodeURIComponent(value)
    } catch {
      return null
    }
  }
  return null
}

function setCookie(
  reply: FastifyReply,
  name: string,
  value: string,
  options: { secure: boolean; sameSite?: 'Lax' | 'Strict' } & ({ expires: Date } | { maxAge: number }),
): void {
  const lifetime = 'expires' in options ? `Expires=${options.expires.toUTCString()}` : `Max-Age=${options.maxAge}`
  const secure = options.secure ? '; Secure' : ''
  // Fastify keeps earlier set-cookie headers and adds this one
  reply.header(
    'set-cookie',
    `${name}=${encodeURIComponent(value)}; Path=/; ${lifetime}; HttpOnly; SameSite=${options.sameSite ?? 'Lax'}${secure}`,
  )
}

function clearCookie(reply: FastifyReply, name: string, c: RC): void {
  setCookie(reply, name, '', { secure: c.secureCookies, maxAge: 0 })
}

// #if totp
// After a correct first factor: the user still has to enter their 2FA code.
function setPendingMfaCookie(reply: FastifyReply, userId: string, c: RC): void {
  setCookie(reply, 'auth_pending_mfa', signPendingMfa(userId, c.secret), { secure: c.secureCookies, maxAge: 300 })
}
// #endif

function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date, c: RC): void {
  setCookie(reply, c.cookieName, token, {
    secure: c.secureCookies,
    expires: expiresAt,
  })
}

function clearSessionCookie(reply: FastifyReply, c: RC): void {
  clearCookie(reply, c.cookieName, c)
}

function getToken(req: FastifyRequest, c: RC): string | null {
  return getCookie(req, c.cookieName)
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
 * Attaches req.authUser and req.authSession if valid. Does not reject unauthenticated requests.
 */
export function createFastifySessionHook(config: AuthConfig) {
  const rc = resolveConfig(config)
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = getToken(req, rc)
    const result = await validateRequest(rc.db, token)
    if (result) {
      req.authUser = result.user
      req.authSession = result.session
      if (result.session.expiresAt > new Date(Date.now() + 1000 * 60 * 60 * 24 * 15)) {
        setSessionCookie(reply, token!, result.session.expiresAt, rc)
      }
    }
  }
}

/** Rejects unauthenticated requests with 401. Use as a preHandler, after createFastifySessionHook. */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.authUser) await reply.status(401).send({ error: 'Unauthorized' })
}

/**
 * Creates a Fastify plugin with all auth routes.
 *
 * Usage:
 *   const app = fastify({ trustProxy: true })  // only behind a proxy: rate limits use req.ip
 *   app.register(createFastifyAuthPlugin({ db, secret, providers: [...] }), { prefix: '/auth' })
 */
export function createFastifyAuthPlugin(config: AuthConfig): FastifyPluginAsync {
  const rc = resolveConfig(config)

  return async function authPlugin(fastify: FastifyInstance): Promise<void> {
    // CSRF guard — validates on all mutating requests
    fastify.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
      if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
        const cookieToken = getCookie(req, 'csrf_token')
        const headerToken = (req.headers['x-csrf-token'] as string) ?? ''
        if (!cookieToken || cookieToken !== headerToken) {
          reply.status(403).send({ error: 'csrf-invalid' })
          return reply
        }
      }
    })

    // GET /csrf-token — returns CSRF token, sets httpOnly cookie
    fastify.get('/csrf-token', async (_req: FastifyRequest, reply: FastifyReply) => {
      const token = generateCsrfToken()
      setCookie(reply, 'csrf_token', token, { secure: rc.secureCookies, sameSite: 'Strict', maxAge: 86400 })
      reply.header('X-CSRF-Token', token)
      return { token }
    })

    // #if email-password
    fastify.post('/signup', async (req: FastifyRequest, reply: FastifyReply) => {
      const { email, password } = (req.body ?? {}) as { email: string; password: string }
      if (!isText(email, password)) {
        reply.status(400).send({ error: 'email and password required' })
        return
      }
      const ip = req.ip
      const r = await signupWithPassword(rc.db, ip, email, password, rc.rules, req.body as Record<string, unknown>)
      if (!r.ok) {
        reply.status(r.status ?? (r.error === 'rate-limited' ? 429 : 409)).send({ error: r.error })
        return
      }
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      reply.status(201).send({ user: sanitizeUser(r.data.user) })
    })

    fastify.post('/login', async (req: FastifyRequest, reply: FastifyReply) => {
      const { email, password } = (req.body ?? {}) as { email: string; password: string }
      if (!isText(email, password)) {
        reply.status(400).send({ error: 'email and password required' })
        return
      }
      const ip = req.ip
      const r = await loginWithPassword(rc.db, ip, email, password)
      if (!r.ok) {
        reply.status(r.error === 'rate-limited' ? 429 : 401).send({ error: r.error })
        return
      }
      // #if totp
      if (r.data.needsTotp) {
        setPendingMfaCookie(reply, r.data.user.id, rc)
        return { requiresTotp: true }
      }
      // #endif
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      return { user: sanitizeUser(r.data.user) }
    })
    // #endif

    fastify.post('/logout', async (req: FastifyRequest, reply: FastifyReply) => {
      const token = getToken(req, rc)
      if (token) await logout(rc.db, hashSessionToken(token))
      clearSessionCookie(reply, rc)
      return { ok: true }
    })

    fastify.get('/session', async (req: FastifyRequest, reply: FastifyReply) => {
      const r = await validateRequest(rc.db, getToken(req, rc))
      if (!r) {
        reply.status(401).send({ user: null, error: 'unauthorized' })
        return
      }
      return { user: sanitizeUser(r.user) }
    })

    fastify.get('/sessions', async (req: FastifyRequest, reply: FastifyReply) => {
      const r = await validateRequest(rc.db, getToken(req, rc))
      if (!r) {
        reply.status(401).send({ error: 'unauthorized' })
        return
      }
      const sessions = await listUserSessions(rc.db, r.user.id)
      return { sessions }
    })

    fastify.post('/sessions/revoke', async (req: FastifyRequest, reply: FastifyReply) => {
      const r = await validateRequest(rc.db, getToken(req, rc))
      if (!r) {
        reply.status(401).send({ error: 'unauthorized' })
        return
      }
      const { sessionId } = (req.body ?? {}) as { sessionId: string }
      if (!isText(sessionId)) {
        reply.status(400).send({ error: 'sessionId required' })
        return
      }
      await revokeSession(rc.db, r.user.id, sessionId)
      return { ok: true }
    })

    fastify.post('/sessions/revoke-all', async (req: FastifyRequest, reply: FastifyReply) => {
      const r = await validateRequest(rc.db, getToken(req, rc))
      if (!r) {
        reply.status(401).send({ error: 'unauthorized' })
        return
      }
      await revokeAllSessions(rc.db, r.user.id)
      clearSessionCookie(reply, rc)
      return { ok: true }
    })

    for (const route of ACCOUNT_ROUTES) {
      fastify.post(`/${route}`, async (req: FastifyRequest, reply: FastifyReply) => {
        const r = await handleAccount(rc, route, getToken(req, rc), (req.body ?? {}) as Record<string, unknown>)
        if (r.signedOut) clearSessionCookie(reply, rc)
        // #if passkeys
        if (r.session) setSessionCookie(reply, r.session.token, r.session.expiresAt, rc)
        // #endif
        return reply.status(r.status).send(r.body)
      })
    }

    // #if passkeys | teams
    for (const page of ACCOUNT_PAGES) {
      fastify.get(`/${page}`, async (req: FastifyRequest, reply: FastifyReply) => {
        const r = await readAccount(
          rc,
          page,
          getToken(req, rc),
          // #if teams
          (req.query as Record<string, unknown>)['teamId'],
          // #endif
        )
        return reply.status(r.status).send(r.body)
      })
    }
    // #endif

    fastify.get('/email/change/confirm', async (req: FastifyRequest, reply: FastifyReply) => {
      const r = await confirmEmailChange(rc, getToken(req, rc), (req.query as Record<string, unknown>)['token'])
      return r.status === 200 ? reply.redirect(`${rc.appUrl}/`) : reply.status(r.status).send(r.body)
    })

    // #if magic-link
    fastify.post('/magic-link', async (req: FastifyRequest, reply: FastifyReply) => {
      const { email } = (req.body ?? {}) as { email: string }
      if (!isText(email)) {
        reply.status(400).send({ error: 'email required' })
        return
      }
      const ip = req.ip
      const r = await createMagicLink(rc.db, email, ip, rc.rules)
      if (!r.ok) {
        // a rule refused. Answer as usual, or the reply would tell who has an account
        if (r.status) return { ok: true }
        reply.status(r.error === 'rate-limited' ? 429 : 400).send({ error: r.error })
        return
      }
      const magicLinkUrl = `${rc.basePath}/magic-link/verify?token=${r.data.token}`
      sendEmail(buildMagicLinkEmail({ email: r.data.email, magicLinkUrl }), rc.email).catch(console.error)
      return { ok: true }
    })

    fastify.get('/magic-link/verify', async (req: FastifyRequest, reply: FastifyReply) => {
      const { token } = req.query as Record<string, string>
      if (!isText(token)) {
        reply.status(400).send({ error: 'token required' })
        return
      }
      const r = await verifyMagicLink(rc.db, token!)
      if (!r.ok) {
        reply.status(400).send({ error: r.error })
        return
      }
      // #if totp
      if (r.data.needsTotp) {
        setPendingMfaCookie(reply, r.data.user.id, rc)
        return reply.redirect(`${rc.appUrl}/login/verify`)
      }
      // #endif
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      return { user: sanitizeUser(r.data.user) }
    })
    // #endif

    // #if oauth-*
    fastify.get('/oauth/:provider', async (req: FastifyRequest, reply: FastifyReply) => {
      const provider = (req.params as Record<string, string>)?.['provider']
      if (!provider) {
        reply.status(400).send({ error: 'provider required' })
        return
      }
      const r = createOAuthRedirect(rc, provider)
      if (!r.ok) {
        reply.status(400).send({ error: r.error })
        return
      }
      setCookie(reply, 'oauth_code_verifier', r.data.codeVerifier, { secure: rc.secureCookies, maxAge: 600 })
      setCookie(reply, 'oauth_state', r.data.state, { secure: rc.secureCookies, maxAge: 600 })
      return reply.redirect(r.data.url.toString())
    })

    fastify.get('/oauth/:provider/callback', async (req: FastifyRequest, reply: FastifyReply) => {
      const provider = (req.params as Record<string, string>)?.['provider']
      if (!provider) {
        reply.status(400).send({ error: 'provider required' })
        return
      }
      const q = req.query as Record<string, string>
      const stateCookie = getCookie(req, 'oauth_state')
      const verifierCookie = getCookie(req, 'oauth_code_verifier')
      if (!q['code'] || !q['state'] || q['state'] !== stateCookie || !verifierCookie) {
        reply.status(400).send({ error: 'oauth-state-mismatch' })
        return
      }
      clearCookie(reply, 'oauth_state', rc)
      clearCookie(reply, 'oauth_code_verifier', rc)
      const r = await handleOAuthCallback(rc.db, rc, provider, q['code']!, verifierCookie)
      if (!r.ok) {
        reply.status(r.status ?? 400).send({ error: r.error })
        return
      }
      // #if totp
      if (r.data.needsTotp) {
        setPendingMfaCookie(reply, r.data.user.id, rc)
        return reply.redirect(`${rc.appUrl}/login/verify`)
      }
      // #endif
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      return reply.redirect('/')
    })
    // #endif

    // #if totp
    fastify.post('/totp/verify', async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = readPendingMfa(getCookie(req, 'auth_pending_mfa') ?? undefined, rc.secret)
      const { code } = (req.body ?? {}) as { code: string }
      if (!userId || !isText(code)) {
        reply.status(userId ? 400 : 401).send({ error: 'invalid request' })
        return
      }
      const ip = req.ip
      const r = await completeTotpLogin(rc.db, rc.secret, userId, code, ip)
      if (!r.ok) {
        reply.status(r.error === 'rate-limited' ? 429 : 401).send({ error: r.error })
        return
      }
      clearCookie(reply, 'auth_pending_mfa', rc)
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      return { user: sanitizeUser(r.data.user) }
    })

    fastify.post('/totp/backup', async (req: FastifyRequest, reply: FastifyReply) => {
      const userId = readPendingMfa(getCookie(req, 'auth_pending_mfa') ?? undefined, rc.secret)
      const { code } = (req.body ?? {}) as { code: string }
      if (!userId || !isText(code)) {
        reply.status(userId ? 400 : 401).send({ error: 'invalid request' })
        return
      }
      const r = await verifyBackupCode(rc.db, userId, code)
      if (!r.ok) {
        reply.status(r.error === 'rate-limited' ? 429 : 401).send({ error: r.error })
        return
      }
      clearCookie(reply, 'auth_pending_mfa', rc)
      setSessionCookie(reply, r.data.token, r.data.session.expiresAt, rc)
      return { user: sanitizeUser(r.data.user) }
    })

    // Turning 2FA on: setup returns a secret for the authenticator app, enable checks its first code
    fastify.post('/totp/setup', async (req: FastifyRequest, reply: FastifyReply) => {
      const s = await validateRequest(rc.db, getToken(req, rc))
      if (!s) return reply.status(401).send({ error: 'unauthorized' })
      const r = await startTotpSetup(rc.db, s.user, rc.secret, new URL(rc.appUrl).hostname, rc.rules)
      return r.ok ? r.data : reply.status(400).send({ error: r.error })
    })

    fastify.post('/totp/enable', async (req: FastifyRequest, reply: FastifyReply) => {
      const s = await validateRequest(rc.db, getToken(req, rc))
      if (!s) return reply.status(401).send({ error: 'unauthorized' })
      const { setupToken, code } = (req.body ?? {}) as { setupToken: string; code: string }
      if (!isText(setupToken, code)) return reply.status(400).send({ error: 'setupToken and code required' })
      const r = await enableTotp(rc.db, rc.secret, s.user.id, setupToken, code)
      return r.ok ? r.data : reply.status(400).send({ error: r.error })
    })

    fastify.post('/totp/disable', async (req: FastifyRequest, reply: FastifyReply) => {
      const s = await validateRequest(rc.db, getToken(req, rc))
      if (!s) return reply.status(401).send({ error: 'unauthorized' })
      const { code } = (req.body ?? {}) as { code: string }
      if (!isText(code)) return reply.status(400).send({ error: 'code required' })
      const r = await disableTotp(rc.db, rc.secret, s.user.id, code)
      return r.ok ? r.data : reply.status(r.error === 'rate-limited' ? 429 : 400).send({ error: r.error })
    })

    // #endif

    // #if email-password | totp
    fastify.post('/verify-email/request', async (req: FastifyRequest, reply: FastifyReply) => {
      const s = await validateRequest(rc.db, getToken(req, rc))
      if (!s) return reply.status(401).send({ error: 'unauthorized' })
      const r = await createEmailVerification(rc.db, s.user)
      if (!r.ok) return reply.status(429).send({ error: r.error })
      const verifyUrl = `${rc.basePath}/verify-email?token=${r.data.token}`
      sendEmail(buildVerifyEmail({ email: s.user.email, verifyUrl }), rc.email).catch(console.error)
      return { ok: true }
    })

    fastify.get('/verify-email', async (req: FastifyRequest, reply: FastifyReply) => {
      const s = await validateRequest(rc.db, getToken(req, rc))
      if (!s) return reply.status(401).send({ error: 'unauthorized' })
      const { token } = req.query as Record<string, string>
      if (!isText(token)) return reply.status(400).send({ error: 'token required' })
      const r = await verifyEmail(rc.db, s.user.id, token!)
      if (!r.ok) return reply.status(400).send({ error: r.error })
      return reply.redirect(`${rc.appUrl}${AFTER_VERIFY}`)
    })
    // #endif

    // #if email-password
    fastify.post('/password-reset/request', async (req: FastifyRequest, reply: FastifyReply) => {
      const { email } = (req.body ?? {}) as { email: string }
      if (!isText(email)) {
        reply.status(400).send({ error: 'email required' })
        return
      }
      const r = await createPasswordResetToken(rc.db, email)
      if (r.ok && r.data.token) {
        const resetUrl = `${rc.appUrl}/reset-password?token=${r.data.token}`
        sendEmail(buildPasswordResetEmail({ email: r.data.email, resetUrl }), rc.email).catch(console.error)
      }
      return { ok: true }
    })

    fastify.post('/password-reset/confirm', async (req: FastifyRequest, reply: FastifyReply) => {
      const { token, password } = (req.body ?? {}) as { token: string; password: string }
      if (!isText(token, password)) {
        reply.status(400).send({ error: 'token and password required' })
        return
      }
      const r = await confirmPasswordReset(rc.db, token, password, rc.rules, req.ip)
      if (!r.ok) {
        reply.status(400).send({ error: r.error })
        return
      }
      clearSessionCookie(reply, rc)
      return { ok: true }
    })
    // #endif

    // #if jwt
    fastify.post('/refresh', async (req: FastifyRequest, reply: FastifyReply) => {
      const refreshToken = getCookie(req, 'refresh_token')
      if (!refreshToken) {
        reply.status(401).send({ error: 'token-invalid' })
        return
      }
      const r = await refreshAccessToken(rc.db, refreshToken, rc.secret)
      if (!r.ok) {
        reply.status(401).send({ error: r.error })
        return
      }
      setCookie(reply, 'access_token', r.data.accessToken, { secure: rc.secureCookies, expires: r.data.expiresAt })
      return { ok: true }
    })

    fastify.post('/refresh/revoke', async (req: FastifyRequest, _reply: FastifyReply) => {
      const refreshToken = getCookie(req, 'refresh_token')
      if (refreshToken) await revokeRefreshToken(rc.db, refreshToken)
      return { ok: true }
    })
    // #endif
  }
}
