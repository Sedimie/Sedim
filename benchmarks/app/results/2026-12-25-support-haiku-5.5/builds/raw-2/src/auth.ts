import { randomBytes } from 'node:crypto'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { config } from './config'
import { db } from './db/index'
import { passwordResets, sessions, users } from './db/schema'
import { sendMail } from './mailer'
import {
  burnPasswordTime,
  charLength,
  hashPassword,
  isTeamEmail,
  isValidPassword,
  mac,
  normalizeEmail,
  openToken,
  safeEqual,
  seal,
  signToken,
  unseal,
  verifyPassword,
} from './security'
import { generateSecret, normalizeTotpCode, verifyTotp } from './totp'

export type UserRow = typeof users.$inferSelect

declare global {
  namespace Express {
    interface Request {
      /** Set by requireLogin. */
      authUser?: UserRow
      sessionId?: string
    }
  }
}

const SESSION_COOKIE = 'sid'
const CSRF_COOKIE = 'csrf'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PENDING_TTL_MS = 5 * 60 * 1000
const RESET_TTL_MS = 60 * 60 * 1000
const SETUP_TTL_MS = 10 * 60 * 1000
const BACKUP_CODE_COUNT = 10

export type PublicUser = { id: number; email: string; name: string; isTeam: boolean }

export function publicUser(u: { id: number; email: string; name: string }): PublicUser {
  return { id: u.id, email: u.email, name: u.name, isTeam: isTeamEmail(u.email) }
}

function cookieOptions(maxAgeMs?: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: config.cookieSecure,
    path: '/',
    ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
  }
}

function bodyOf(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message)
}

// ---- Sessions ----

async function startSession(res: Response, userId: number, verified: boolean): Promise<void> {
  const id = randomBytes(32).toString('base64url')
  const now = Date.now()
  const ttl = verified ? SESSION_TTL_MS : PENDING_TTL_MS
  await db.insert(sessions).values({
    id,
    userId,
    verified,
    createdAt: new Date(now),
    expiresAt: new Date(now + ttl),
  })
  res.cookie(SESSION_COOKIE, id, cookieOptions(ttl))
}

/** Finds the session from the cookie. `verified` selects a logged-in or a pending (2FA) session. */
async function findSession(req: Request, verified: boolean) {
  const sid = req.cookies?.[SESSION_COOKIE]
  if (typeof sid !== 'string') return null
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sid)).limit(1)
  if (!row || row.verified !== verified) return null
  if (row.expiresAt.getTime() <= Date.now()) {
    await db.delete(sessions).where(eq(sessions.id, sid))
    return null
  }
  const [user] = await db.select().from(users).where(eq(users.id, row.userId)).limit(1)
  if (!user) return null
  return { sessionId: sid, user }
}

/** Rejects with 401 unless the request has a logged-in session. Sets req.authUser. */
export async function requireLogin(req: Request, res: Response, next: NextFunction) {
  const found = await findSession(req, true)
  if (!found) {
    res.status(401).json({ error: 'not logged in' })
    return
  }
  req.authUser = found.user
  req.sessionId = found.sessionId
  next()
}

/** Double-submit CSRF check: the x-csrf-token header must equal the csrf cookie. */
function requireCsrf(req: Request, res: Response, next: NextFunction) {
  const cookie = req.cookies?.[CSRF_COOKIE]
  const header = req.get('x-csrf-token')
  if (typeof cookie !== 'string' || !header || !safeEqual(cookie, header)) {
    res.status(403).json({ error: 'invalid csrf token' })
    return
  }
  next()
}

/** Completes a pending (2FA) login. A wrong code discards the pending session. */
async function completeLogin(req: Request, res: Response, ok: (user: UserRow) => Promise<boolean>) {
  const pending = await findSession(req, false)
  if (!pending) {
    res.status(401).json({ error: 'no login in progress' })
    return
  }
  if (!(await ok(pending.user))) {
    await db.delete(sessions).where(eq(sessions.id, pending.sessionId))
    res.clearCookie(SESSION_COOKIE, cookieOptions())
    res.status(401).json({ error: 'invalid code' })
    return
  }
  await db
    .update(sessions)
    .set({ verified: true, expiresAt: new Date(Date.now() + SESSION_TTL_MS) })
    .where(eq(sessions.id, pending.sessionId))
  res.cookie(SESSION_COOKIE, pending.sessionId, cookieOptions(SESSION_TTL_MS))
  res.json({ user: publicUser(pending.user) })
}

// ---- Routes ----

export const authRouter = Router()

authRouter.get('/csrf-token', (req, res) => {
  const existing = req.cookies?.[CSRF_COOKIE]
  const token =
    typeof existing === 'string' && /^[A-Za-z0-9_-]{43}$/.test(existing)
      ? existing
      : randomBytes(32).toString('base64url')
  res.cookie(CSRF_COOKIE, token, { ...cookieOptions(), sameSite: 'strict' })
  res.json({ token })
})

authRouter.post('/signup', requireCsrf, async (req, res) => {
  const body = bodyOf(req)
  const email = normalizeEmail(body['email'])
  const name = typeof body['name'] === 'string' ? body['name'].trim() : ''
  if (!email) return void res.status(400).json({ error: 'invalid email' })
  if (!isValidPassword(body['password'])) {
    return void res.status(400).json({ error: 'password must be 8 to 200 characters' })
  }
  if (charLength(name) < 1 || charLength(name) > 60) {
    return void res.status(400).json({ error: 'name must be 1 to 60 characters' })
  }
  if (body['acceptTerms'] !== true) {
    return void res.status(400).json({ error: 'terms must be accepted' })
  }

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (existing) return void res.status(409).json({ error: 'email already taken' })

  const now = new Date()
  let user: UserRow
  try {
    ;[user] = await db
      .insert(users)
      .values({
        email,
        name,
        passwordHash: await hashPassword(body['password']),
        acceptedTermsAt: now,
        createdAt: now,
      })
      .returning()
  } catch (err) {
    if (isUniqueViolation(err)) return void res.status(409).json({ error: 'email already taken' })
    throw err
  }
  if (!user) throw new Error('insert returned no user')

  sendMail({ to: email, subject: 'Welcome', text: `Hi ${name}, welcome! Your account is ready.` })
  await startSession(res, user.id, true)
  res.status(201).json({ user: publicUser(user) })
})

authRouter.post('/login', requireCsrf, async (req, res) => {
  const body = bodyOf(req)
  const email = normalizeEmail(body['email'])
  const password = body['password']
  if (!email || typeof password !== 'string') {
    return void res.status(400).json({ error: 'email and password are required' })
  }
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!user) {
    await burnPasswordTime(password)
    return void res.status(401).json({ error: 'invalid email or password' })
  }
  if (!(await verifyPassword(password, user.passwordHash))) {
    return void res.status(401).json({ error: 'invalid email or password' })
  }

  if (user.totpEnabled) {
    await startSession(res, user.id, false)
    return void res.json({ requiresTotp: true })
  }
  await startSession(res, user.id, true)
  res.json({ user: publicUser(user) })
})

authRouter.post('/totp/verify', requireCsrf, (req, res) => {
  const code = normalizeTotpCode(bodyOf(req)['code'])
  return completeLogin(req, res, async (user) => {
    if (!code || !user.totpEnabled || !user.totpSecret) return false
    const step = verifyTotp(unseal(user.totpSecret), code, user.totpLastStep)
    if (step === null) return false
    await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
    return true
  })
})

authRouter.post('/totp/backup', requireCsrf, (req, res) => {
  const raw = bodyOf(req)['code']
  const code = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[^0-9a-f]/g, '') : ''
  return completeLogin(req, res, async (user) => {
    if (!code || !user.totpEnabled || !user.backupCodeHashes) return false
    const hashes = JSON.parse(user.backupCodeHashes) as string[]
    const index = hashes.indexOf(mac('backup', code))
    if (index < 0) return false
    hashes.splice(index, 1)
    await db.update(users).set({ backupCodeHashes: JSON.stringify(hashes) }).where(eq(users.id, user.id))
    return true
  })
})

authRouter.post('/totp/setup', requireCsrf, requireLogin, (req, res) => {
  const user = req.authUser!
  if (user.totpEnabled) return void res.status(400).json({ error: 'two-factor is already on' })
  const secret = generateSecret()
  const setupToken = signToken({ u: user.id, s: secret, e: Date.now() + SETUP_TTL_MS })
  res.json({ secret, setupToken })
})

authRouter.post('/totp/enable', requireCsrf, requireLogin, async (req, res) => {
  const user = req.authUser!
  const body = bodyOf(req)
  if (user.totpEnabled) return void res.status(400).json({ error: 'two-factor is already on' })

  const setup = openToken<{ u: number; s: string; e: number }>(body['setupToken'])
  if (!setup || setup.u !== user.id || setup.e < Date.now()) {
    return void res.status(400).json({ error: 'invalid or expired setup token' })
  }
  const code = normalizeTotpCode(body['code'])
  // The enabling code is not marked as used, so a login right after setup works.
  if (!code || verifyTotp(setup.s, code, 0) === null) {
    return void res.status(400).json({ error: 'wrong code' })
  }

  const backupCodes = Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const hex = randomBytes(5).toString('hex')
    return `${hex.slice(0, 5)}-${hex.slice(5)}`
  })
  await db
    .update(users)
    .set({
      totpSecret: seal(setup.s),
      totpEnabled: true,
      backupCodeHashes: JSON.stringify(backupCodes.map((c) => mac('backup', c.replace('-', '')))),
    })
    .where(eq(users.id, user.id))
  res.json({ backupCodes })
})

authRouter.post('/logout', requireCsrf, async (req, res) => {
  const sid = req.cookies?.[SESSION_COOKIE]
  if (typeof sid === 'string') await db.delete(sessions).where(eq(sessions.id, sid))
  res.clearCookie(SESSION_COOKIE, cookieOptions())
  res.json({ ok: true })
})

authRouter.get('/session', requireLogin, (req, res) => {
  res.json({ user: publicUser(req.authUser!) })
})

authRouter.get('/sessions', requireLogin, async (req, res) => {
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, req.authUser!.id),
        eq(sessions.verified, true),
        gt(sessions.expiresAt, new Date()),
      ),
    )
  res.json({ sessions: rows })
})

authRouter.post('/sessions/revoke', requireCsrf, requireLogin, async (req, res) => {
  const sessionId = bodyOf(req)['sessionId']
  if (typeof sessionId !== 'string') return void res.status(400).json({ error: 'sessionId is required' })
  const removed = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, req.authUser!.id)))
    .returning({ id: sessions.id })
  if (removed.length === 0) return void res.status(404).json({ error: 'no such session' })
  if (sessionId === req.sessionId) res.clearCookie(SESSION_COOKIE, cookieOptions())
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', requireCsrf, async (req, res) => {
  const email = normalizeEmail(bodyOf(req)['email'])
  if (email) {
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
    if (user) {
      const token = randomBytes(32).toString('base64url')
      await db.insert(passwordResets).values({
        tokenHash: mac('reset', token),
        userId: user.id,
        expiresAt: new Date(Date.now() + RESET_TTL_MS),
      })
      // The app has no public URL setting, so the link points at the local server.
      sendMail({
        to: user.email,
        subject: 'Reset your password',
        text: `Reset your password with this link (valid for one hour): http://localhost:${config.port}/reset-password?token=${token}`,
      })
    }
  }
  // Same answer whether or not the email exists.
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', requireCsrf, async (req, res) => {
  const body = bodyOf(req)
  const token = body['token']
  if (typeof token !== 'string' || !isValidPassword(body['password'])) {
    return void res.status(400).json({ error: 'token and a valid password are required' })
  }
  const now = new Date()
  // Claim the token atomically so it can be used once.
  const [claimed] = await db
    .update(passwordResets)
    .set({ usedAt: now })
    .where(
      and(
        eq(passwordResets.tokenHash, mac('reset', token)),
        isNull(passwordResets.usedAt),
        gt(passwordResets.expiresAt, now),
      ),
    )
    .returning()
  if (!claimed) return void res.status(400).json({ error: 'invalid or expired token' })

  const passwordHash = await hashPassword(body['password'])
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, claimed.userId))
    // A reset ends every existing login.
    await tx.delete(sessions).where(eq(sessions.userId, claimed.userId))
  })
  res.json({ ok: true })
})
