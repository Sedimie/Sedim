import { Router, type CookieOptions, type NextFunction, type Request, type Response } from 'express'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { config } from './config'
import { db, isUniqueViolation } from './db'
import { backupCodes, passwordResets, sessions, users } from './db/schema'
import { sendMail } from './mailer'
import {
  decryptSecret,
  encryptSecret,
  generateBackupCode,
  generateTotpSecret,
  hashPassword,
  normalizeBackupCode,
  randomToken,
  safeEqual,
  sha256Hex,
  sign,
  unsign,
  verifyPassword,
  verifyTotp,
} from './crypto'

export interface AuthUser {
  id: string
  email: string
  name: string
  isTeam: boolean
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
      sessionId?: string
      pendingUserId?: string
    }
  }
}

const SESSION_COOKIE = 'sid'
const CSRF_COOKIE = 'csrf'
const SESSION_MS = 30 * 24 * 60 * 60 * 1000
const PENDING_MS = 5 * 60 * 1000
const RESET_MS = 60 * 60 * 1000
const BACKUP_CODE_COUNT = 10

type UserRow = typeof users.$inferSelect

export function parseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}

export function isTeamEmail(email: string): boolean {
  return email.endsWith(`@${config.teamDomain}`)
}

function toAuthUser(row: Pick<UserRow, 'id' | 'email' | 'name'>): AuthUser {
  return { id: row.id, email: row.email, name: row.name, isTeam: isTeamEmail(row.email) }
}

const validPassword = (p: unknown): p is string =>
  typeof p === 'string' && p.length >= 8 && p.length <= 200

const fail = (res: Response, status: number, error: string): void => {
  res.status(status).json({ error })
}

function cookieOptions(maxAge?: number): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.secureCookies,
    path: '/',
    ...(maxAge !== undefined ? { maxAge } : {}),
  }
}

/** Reads the signed session cookie and fills req.user (logged in) or req.pendingUserId. */
export async function loadSession(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const raw = req.cookies?.[SESSION_COOKIE]
  const id = typeof raw === 'string' ? unsign(raw) : null
  if (id) {
    const [row] = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.id, id), gt(sessions.expiresAt, new Date().toISOString())))
      .limit(1)
    if (row) {
      req.sessionId = id
      if (row.session.pending) req.pendingUserId = row.user.id
      else req.user = toAuthUser(row.user)
    }
  }
  next()
}

export function requireUser(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    fail(res, 401, 'Not logged in')
    return
  }
  next()
}

async function startSession(req: Request, res: Response, userId: string, pending: boolean): Promise<void> {
  if (req.sessionId) await db.delete(sessions).where(eq(sessions.id, req.sessionId))
  const id = randomToken(24)
  const now = Date.now()
  const ttl = pending ? PENDING_MS : SESSION_MS
  await db.insert(sessions).values({
    id,
    userId,
    pending,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl).toISOString(),
  })
  res.cookie(SESSION_COOKIE, sign(id), cookieOptions(ttl))
  req.sessionId = id
  req.pendingUserId = pending ? userId : undefined
  req.user = undefined
}

async function endSession(req: Request, res: Response): Promise<void> {
  if (req.sessionId) await db.delete(sessions).where(eq(sessions.id, req.sessionId))
  res.clearCookie(SESSION_COOKIE, cookieOptions())
  req.sessionId = undefined
  req.user = undefined
  req.pendingUserId = undefined
}

/** Double-submit check: the x-csrf-token header must equal the csrf cookie, and be signed. */
function csrfCheck(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST') return next()
  const header = req.get('x-csrf-token')
  const cookie = req.cookies?.[CSRF_COOKIE]
  if (!header || typeof cookie !== 'string' || !safeEqual(header, cookie) || !unsign(header)) {
    fail(res, 403, 'Bad CSRF token')
    return
  }
  next()
}

/** The user waiting on a TOTP code, if the pending session is valid and has two-factor on. */
async function pendingUser(req: Request): Promise<(UserRow & { totpSecret: string }) | null> {
  if (!req.pendingUserId) return null
  const [row] = await db.select().from(users).where(eq(users.id, req.pendingUserId)).limit(1)
  if (!row || !row.totpEnabled || !row.totpSecret) return null
  return { ...row, totpSecret: row.totpSecret }
}

export const authRouter = Router()
authRouter.use(csrfCheck)

authRouter.get('/csrf-token', (_req, res) => {
  const token = sign(randomToken(24))
  res.cookie(CSRF_COOKIE, token, cookieOptions(24 * 60 * 60 * 1000))
  res.json({ token })
})

authRouter.post('/signup', async (req, res) => {
  const { email, password, name, acceptTerms } = req.body ?? {}
  const mail = parseEmail(email)
  if (!mail) return fail(res, 400, 'Invalid email')
  if (!validPassword(password)) return fail(res, 400, 'Password must be 8 to 200 characters')
  const cleanName = typeof name === 'string' ? name.trim() : ''
  if (cleanName.length < 1 || cleanName.length > 60) return fail(res, 400, 'Name must be 1 to 60 characters')
  if (acceptTerms !== true) return fail(res, 400, 'You must accept the terms')

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, mail)).limit(1)
  if (existing) return fail(res, 409, 'Email already registered')

  const id = randomUUID()
  try {
    await db.insert(users).values({
      id,
      email: mail,
      name: cleanName,
      passwordHash: await hashPassword(password),
      totpEnabled: false,
      totpLastStep: 0,
      createdAt: new Date().toISOString(),
    })
  } catch (err) {
    if (isUniqueViolation(err)) return fail(res, 409, 'Email already registered')
    throw err
  }

  await startSession(req, res, id, false)
  sendMail({ to: mail, subject: 'Welcome', text: `Hi ${cleanName}, welcome!` })
  res.status(201).json({ user: { id, email: mail, name: cleanName, isTeam: isTeamEmail(mail) } })
})

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {}
  const mail = parseEmail(email)
  const [row] = mail ? await db.select().from(users).where(eq(users.email, mail)).limit(1) : []
  const passwordOk =
    typeof password === 'string' && row !== undefined && (await verifyPassword(password, row.passwordHash))
  if (!row || !passwordOk) return fail(res, 401, 'Invalid email or password')

  if (row.totpEnabled) {
    await startSession(req, res, row.id, true)
    res.json({ requiresTotp: true })
    return
  }
  await startSession(req, res, row.id, false)
  res.json({ user: toAuthUser(row) })
})

authRouter.post('/totp/verify', async (req, res) => {
  const row = await pendingUser(req)
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  if (!row || !/^\d{6}$/.test(code)) return fail(res, 401, 'Invalid code')

  const step = verifyTotp(decryptSecret(row.totpSecret), code, row.totpLastStep)
  if (step === null) return fail(res, 401, 'Invalid code')
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, row.id))
  await startSession(req, res, row.id, false)
  res.json({ user: toAuthUser(row) })
})

authRouter.post('/totp/backup', async (req, res) => {
  const row = await pendingUser(req)
  const code = typeof req.body?.code === 'string' ? normalizeBackupCode(req.body.code) : ''
  if (!row || !code) return fail(res, 401, 'Invalid backup code')

  // Claim the code atomically so it can only be used once.
  const claimed = await db
    .update(backupCodes)
    .set({ usedAt: new Date().toISOString() })
    .where(
      and(
        eq(backupCodes.userId, row.id),
        eq(backupCodes.codeHash, sha256Hex(code)),
        isNull(backupCodes.usedAt),
      ),
    )
    .returning({ id: backupCodes.id })
  if (claimed.length === 0) return fail(res, 401, 'Invalid backup code')

  await startSession(req, res, row.id, false)
  res.json({ user: toAuthUser(row) })
})

authRouter.post('/totp/setup', requireUser, async (req, res) => {
  const [row] = await db.select().from(users).where(eq(users.id, req.user!.id)).limit(1)
  if (!row) return fail(res, 401, 'Not logged in')
  if (row.totpEnabled) return fail(res, 400, 'Two-factor is already on')

  const secret = generateTotpSecret()
  const setupToken = randomToken(24)
  await db
    .update(users)
    .set({ totpSecret: encryptSecret(secret), totpSetupToken: setupToken })
    .where(eq(users.id, row.id))
  res.json({ secret, setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const [row] = await db.select().from(users).where(eq(users.id, req.user!.id)).limit(1)
  if (!row) return fail(res, 401, 'Not logged in')
  if (row.totpEnabled) return fail(res, 400, 'Two-factor is already on')

  const { setupToken, code } = req.body ?? {}
  if (
    typeof setupToken !== 'string' ||
    !row.totpSetupToken ||
    !row.totpSecret ||
    !safeEqual(setupToken, row.totpSetupToken)
  ) {
    return fail(res, 400, 'Setup has expired, start again')
  }
  const step = typeof code === 'string' ? verifyTotp(decryptSecret(row.totpSecret), code.trim(), 0) : null
  if (step === null) return fail(res, 400, 'Wrong code')

  const codes = Array.from({ length: BACKUP_CODE_COUNT }, () => generateBackupCode())
  await db.transaction(async (tx) => {
    await tx.delete(backupCodes).where(eq(backupCodes.userId, row.id))
    await tx.insert(backupCodes).values(
      codes.map((c) => ({
        id: randomUUID(),
        userId: row.id,
        codeHash: sha256Hex(normalizeBackupCode(c)),
      })),
    )
    await tx
      .update(users)
      .set({ totpEnabled: true, totpSetupToken: null, totpLastStep: step })
      .where(eq(users.id, row.id))
  })
  res.json({ backupCodes: codes })
})

authRouter.post('/logout', async (req, res) => {
  await endSession(req, res)
  res.json({ ok: true })
})

authRouter.get('/session', requireUser, (req, res) => {
  res.json({ user: req.user })
})

authRouter.get('/sessions', requireUser, async (req, res) => {
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, req.user!.id),
        eq(sessions.pending, false),
        gt(sessions.expiresAt, new Date().toISOString()),
      ),
    )
  res.json({
    sessions: rows.map((r) => ({ id: r.id, createdAt: r.createdAt, current: r.id === req.sessionId })),
  })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const sessionId = req.body?.sessionId
  if (typeof sessionId !== 'string') return fail(res, 400, 'sessionId is required')
  await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, req.user!.id)))
  if (sessionId === req.sessionId) res.clearCookie(SESSION_COOKIE, cookieOptions())
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', async (req, res) => {
  const mail = parseEmail(req.body?.email)
  if (!mail) return fail(res, 400, 'Invalid email')

  // Always answer the same way, so the endpoint does not reveal which emails have accounts.
  const [user] = await db.select().from(users).where(eq(users.email, mail)).limit(1)
  if (user) {
    const token = randomToken(32)
    await db.insert(passwordResets).values({
      tokenHash: sha256Hex(token),
      userId: user.id,
      expiresAt: new Date(Date.now() + RESET_MS).toISOString(),
    })
    sendMail({
      to: mail,
      subject: 'Reset your password',
      text: `Reset your password here: ${config.appUrl}/reset-password?token=${token}`,
    })
  }
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = req.body ?? {}
  if (typeof token !== 'string' || !validPassword(password)) {
    return fail(res, 400, 'Bad token or password')
  }
  const tokenHash = sha256Hex(token)
  const [reset] = await db
    .select()
    .from(passwordResets)
    .where(
      and(
        eq(passwordResets.tokenHash, tokenHash),
        isNull(passwordResets.usedAt),
        gt(passwordResets.expiresAt, new Date().toISOString()),
      ),
    )
    .limit(1)
  if (!reset) return fail(res, 400, 'Invalid or expired token')

  const claimed = await db
    .update(passwordResets)
    .set({ usedAt: new Date().toISOString() })
    .where(and(eq(passwordResets.tokenHash, tokenHash), isNull(passwordResets.usedAt)))
    .returning({ tokenHash: passwordResets.tokenHash })
  if (claimed.length === 0) return fail(res, 400, 'Invalid or expired token')

  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password) })
    .where(eq(users.id, reset.userId))
  // A reset logs out every session for the account.
  await db.delete(sessions).where(eq(sessions.userId, reset.userId))
  res.json({ ok: true })
})
