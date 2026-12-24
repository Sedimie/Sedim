import express, { type Request, type Response, type NextFunction, type CookieOptions } from 'express'
import { timingSafeEqual, randomBytes } from 'node:crypto'
import { config } from './config'
import * as auth from './operations'
import { HttpError, type User, type NewSession } from './operations'

const SESSION_COOKIE = 'auth_session'
const PENDING_COOKIE = 'auth_pending_mfa'
const CSRF_COOKIE = 'csrf_token'

const cookieOptions: CookieOptions = { httpOnly: true, secure: config.secureCookies, sameSite: 'lax', path: '/' }

function cookie(req: Request, name: string): string | null {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' && value !== '' ? value : null
}

/** The named body fields, each a non-empty string. Anything else is rejected with `status`. */
function fields<K extends string>(req: Request, names: K[], status = 400): Record<K, string> {
  const body = (req.body ?? {}) as Record<string, unknown>
  return Object.fromEntries(names.map(name => {
    const value = body[name]
    if (typeof value !== 'string' || value === '') throw new HttpError(status, `${name} is required`)
    return [name, value]
  })) as Record<K, string>
}

const publicUser = ({ id, email }: User) => ({ id, email })

function setSessionCookie(res: Response, session: NewSession): void {
  res.cookie(SESSION_COOKIE, session.token, { ...cookieOptions, expires: session.expiresAt })
}

/** Ends the session the request came with, then signs in with the new one. */
async function signIn(req: Request, res: Response, session: NewSession): Promise<void> {
  const previous = cookie(req, SESSION_COOKIE)
  if (previous) await auth.logout(previous)
  res.clearCookie(PENDING_COOKIE, cookieOptions)
  setSessionCookie(res, session)
}

/** Rejects with 401 without a valid session. Puts the user in res.locals['authUser']. */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = cookie(req, SESSION_COOKIE)
  const result = token ? await auth.validateToken(token) : null
  if (!token || !result) throw new HttpError(401, 'unauthorized')
  if (result.extended) setSessionCookie(res, { token, expiresAt: result.session.expiresAt })
  res.locals['authUser'] = result.user
  next()
}

const currentUser = (res: Response) => res.locals['authUser'] as User

/** Every state-changing request must echo the CSRF cookie in the x-csrf-token header. */
export function csrfProtection(req: Request, _res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const expected = Buffer.from(cookie(req, CSRF_COOKIE) ?? '')
  const given = Buffer.from(req.get('x-csrf-token') ?? '')
  if (!expected.length || expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw new HttpError(403, 'invalid CSRF token')
  }
  next()
}

export const authRouter = express.Router()

authRouter.get('/csrf-token', (req, res) => {
  // reused when present, so that a second tab does not invalidate the first
  const token = cookie(req, CSRF_COOKIE) ?? randomBytes(32).toString('base64url')
  res.cookie(CSRF_COOKIE, token, { ...cookieOptions, sameSite: 'strict', maxAge: 24 * 60 * 60 * 1000 })
  res.json({ token })
})

authRouter.post('/signup', async (req, res) => {
  const { email, password, inviteCode } = fields(req, ['email', 'password', 'inviteCode'])
  const { user, session } = await auth.signup(req.ip ?? 'unknown', email, password, inviteCode)
  await signIn(req, res, session)
  res.status(201).json({ user: publicUser(user) })
})

authRouter.post('/login', async (req, res) => {
  const { email, password } = fields(req, ['email', 'password'], 401)
  const result = await auth.login(req.ip ?? 'unknown', email, password)
  if (result.requiresTotp) {
    // "not logged in yet": drop whatever session this client already had
    const previous = cookie(req, SESSION_COOKIE)
    if (previous) await auth.logout(previous)
    res.clearCookie(SESSION_COOKIE, cookieOptions)
    res.cookie(PENDING_COOKIE, result.pendingToken, { ...cookieOptions, maxAge: result.maxAgeMs })
    res.json({ requiresTotp: true })
    return
  }
  await signIn(req, res, result.session)
  res.json({ user: publicUser(result.user) })
})

for (const [path, method] of [['/totp/verify', 'totp'], ['/totp/backup', 'backup']] as const) {
  authRouter.post(path, async (req, res) => {
    const { code } = fields(req, ['code'], 401)
    const pending = cookie(req, PENDING_COOKIE)
    if (!pending) throw new HttpError(401, 'log in with your password first')
    const { user, session } = await auth.completeSecondFactor(pending, method, code)
    await signIn(req, res, session)
    res.json({ user: publicUser(user) })
  })
}

authRouter.post('/logout', async (req, res) => {
  const token = cookie(req, SESSION_COOKIE)
  if (token) await auth.logout(token)
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.clearCookie(PENDING_COOKIE, cookieOptions)
  res.json({ ok: true })
})

authRouter.get('/session', requireAuth, (_req, res) => {
  res.json({ user: publicUser(currentUser(res)) })
})

authRouter.get('/sessions', requireAuth, async (_req, res) => {
  res.json({ sessions: await auth.listSessions(currentUser(res).id) })
})

authRouter.post('/sessions/revoke', requireAuth, async (req, res) => {
  const { sessionId } = fields(req, ['sessionId'])
  await auth.revokeSession(currentUser(res).id, sessionId)
  res.json({ ok: true })
})

authRouter.post('/totp/setup', requireAuth, async (_req, res) => {
  res.json(await auth.setupTotp(currentUser(res).id))
})

authRouter.post('/password-reset/request', async (req, res) => {
  const { email } = fields(req, ['email'])
  await auth.requestPasswordReset(email)
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = fields(req, ['token', 'password'])
  await auth.confirmPasswordReset(token, password)
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.json({ ok: true })
})

export const invitesRouter = express.Router()

invitesRouter.post('/', requireAuth, async (_req, res) => {
  if (!auth.isAdmin(currentUser(res))) throw new HttpError(403, 'forbidden')
  res.status(201).json({ code: await auth.createInvite() })
})
