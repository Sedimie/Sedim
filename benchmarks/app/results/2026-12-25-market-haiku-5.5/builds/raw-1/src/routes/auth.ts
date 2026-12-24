import { randomBytes } from 'node:crypto'
import type { Request, Response } from 'express'
import { Router } from 'express'
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { db } from '../db'
import { passwordResets, sessions, users } from '../db/schema'
import {
  decryptSecret,
  encryptSecret,
  generateBackupCodes,
  generateTotpSecret,
  hashBackupCode,
  hashPassword,
  matchTotp,
  randomToken,
  readSetupToken,
  safeEqual,
  sha256,
  signSetupToken,
  verifyPassword,
} from '../lib/crypto'
import { HttpError, bodyOf, nowIso } from '../lib/http'
import * as rules from '../lib/rules'
import { sendMail } from '../mailer'
import {
  CSRF_COOKIE,
  MAX_2FA_ATTEMPTS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  cookieOptions,
  requireUser,
  sessionFromCookie,
  startSession,
  userIdOf,
} from '../auth/session'

export const authRouter = Router()

const BACKUP_CODE_COUNT = 10
const SETUP_TTL_MS = 15 * 60 * 1000
const RESET_TTL_MS = 60 * 60 * 1000

type PublicUser = { id: number; email: string }

function publicUser(row: { id: number; email: string }): PublicUser {
  return { id: row.id, email: row.email }
}

function requireField(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new HttpError(400, `${field} is required`)
  return value
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && String((err as { code?: unknown }).code ?? '').startsWith('SQLITE_CONSTRAINT')
}

let dummyHash: Promise<string> | undefined
/** Checked on unknown emails so a login takes about as long whether or not the account exists. */
function timingDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomToken())
  return dummyHash
}

// Every POST under /auth must echo the CSRF cookie in the x-csrf-token header.
authRouter.use((req, _res, next) => {
  if (req.method !== 'POST') return next()
  const cookie: unknown = req.cookies?.[CSRF_COOKIE]
  const header = req.get('x-csrf-token')
  if (typeof cookie !== 'string' || typeof header !== 'string' || !safeEqual(cookie, header)) {
    return next(new HttpError(403, 'invalid csrf token'))
  }
  next()
})

authRouter.get('/csrf-token', (_req, res) => {
  const token = randomToken()
  res.cookie(CSRF_COOKIE, token, cookieOptions())
  res.json({ token })
})

authRouter.post('/signup', async (req, res) => {
  const body = bodyOf(req)
  const email = rules.normalizeEmail(body['email'])
  const pw = rules.password(body['password'])
  const name = rules.displayName(body['displayName'])
  const countryCode = rules.country(body['country'])

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (taken) throw new HttpError(409, 'email already registered')

  const user = await insertUser({
    email,
    passwordHash: await hashPassword(pw),
    displayName: name,
    country: countryCode,
    totpEnabled: false,
    createdAt: nowIso(),
  })
  await startSession(res, user.id, false)
  res.status(201).json({ user: publicUser(user) })
})

async function insertUser(values: typeof users.$inferInsert): Promise<PublicUser> {
  try {
    const [row] = await db.insert(users).values(values).returning({ id: users.id, email: users.email })
    return row!
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'email already registered')
    throw err
  }
}

authRouter.post('/login', async (req, res) => {
  const body = bodyOf(req)
  const email = requireField(body['email'], 'email').trim().toLowerCase()
  const pw = requireField(body['password'], 'password')

  const user = await db.select().from(users).where(eq(users.email, email)).get()
  if (!user) {
    await verifyPassword(pw, await timingDummyHash())
    throw new HttpError(401, 'invalid email or password')
  }
  if (!(await verifyPassword(pw, user.passwordHash))) throw new HttpError(401, 'invalid email or password')

  if (user.totpEnabled) {
    await startSession(res, user.id, true)
    res.json({ requiresTotp: true })
    return
  }
  await startSession(res, user.id, false)
  res.json({ user: publicUser(user) })
})

/** The pending (2FA-waiting) session named by the cookie, or 401. */
async function pendingSession(req: Request) {
  const session = await sessionFromCookie(req)
  if (!session || !session.pending) throw new HttpError(401, 'no login waiting for a code')
  return session
}

/** Counts a wrong code. After MAX_2FA_ATTEMPTS the pending login is dropped. */
async function failSecondFactor(sessionId: string, res: Response): Promise<never> {
  const [row] = await db
    .update(sessions)
    .set({ attempts: sql`${sessions.attempts} + 1` })
    .where(eq(sessions.id, sessionId))
    .returning({ attempts: sessions.attempts })
  if (row && row.attempts >= MAX_2FA_ATTEMPTS) {
    await db.delete(sessions).where(eq(sessions.id, sessionId))
    res.clearCookie(SESSION_COOKIE, { path: '/' })
  }
  throw new HttpError(401, 'invalid code')
}

/** Completes a pending login: the session becomes a normal one. */
async function completeLogin(res: Response, sessionId: string, user: PublicUser): Promise<void> {
  await db
    .update(sessions)
    .set({ pending: false, attempts: 0, expiresAt: Date.now() + SESSION_TTL_MS })
    .where(eq(sessions.id, sessionId))
  res.json({ user })
}

authRouter.post('/totp/verify', async (req, res) => {
  const session = await pendingSession(req)
  const code = requireField(bodyOf(req)['code'], 'code')

  const user = await db.select().from(users).where(eq(users.id, session.userId)).get()
  if (!user || !user.totpEnabled || !user.totpSecret) throw new HttpError(401, 'invalid code')

  const step = matchTotp(decryptSecret(user.totpSecret), code, user.totpLastStep)
  if (step === null) return failSecondFactor(session.id, res)

  // Claim this time step atomically, so one code cannot be used twice even when two requests race.
  const claimed = await db
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
    .returning({ id: users.id })
  if (claimed.length === 0) return failSecondFactor(session.id, res)

  await completeLogin(res, session.id, publicUser(user))
})

authRouter.post('/totp/backup', async (req, res) => {
  const session = await pendingSession(req)
  const code = requireField(bodyOf(req)['code'], 'code')
  const hash = hashBackupCode(code)

  // Read and remove the code in one transaction so it can only be used once.
  const user = await db.transaction(async (tx) => {
    const row = await tx.select().from(users).where(eq(users.id, session.userId)).get()
    if (!row || !row.totpEnabled || !row.backupCodeHashes) return null
    const hashes = JSON.parse(row.backupCodeHashes) as string[]
    const index = hashes.indexOf(hash)
    if (index < 0) return null
    hashes.splice(index, 1)
    await tx.update(users).set({ backupCodeHashes: JSON.stringify(hashes) }).where(eq(users.id, row.id))
    return row
  })
  if (!user) return failSecondFactor(session.id, res)

  await completeLogin(res, session.id, publicUser(user))
})

authRouter.post('/totp/setup', requireUser, async (_req, res) => {
  const secret = generateTotpSecret()
  const setupToken = signSetupToken({ uid: userIdOf(res), secret, exp: Date.now() + SETUP_TTL_MS })
  res.json({ secret, setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const body = bodyOf(req)
  const setupToken = requireField(body['setupToken'], 'setupToken')
  const code = requireField(body['code'], 'code')

  const payload = readSetupToken(setupToken)
  if (!payload || payload.uid !== userIdOf(res) || payload.exp < Date.now()) {
    throw new HttpError(400, 'setup token is invalid or expired')
  }
  const step = matchTotp(payload.secret, code, null)
  if (step === null) throw new HttpError(400, 'wrong code')

  const backup = generateBackupCodes(BACKUP_CODE_COUNT)
  await db
    .update(users)
    .set({
      totpEnabled: true,
      totpSecret: encryptSecret(payload.secret),
      totpLastStep: step,
      backupCodeHashes: JSON.stringify(backup.hashes),
    })
    .where(eq(users.id, userIdOf(res)))
  res.json({ backupCodes: backup.display })
})

authRouter.post('/logout', async (req, res) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token === 'string' && token.length > 0) {
    await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)))
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' })
  res.json({})
})

authRouter.get('/session', requireUser, async (_req, res) => {
  const user = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userIdOf(res))).get()
  if (!user) throw new HttpError(401, 'not signed in')
  res.json({ user: publicUser(user) })
})

authRouter.get('/sessions', requireUser, async (_req, res) => {
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, userIdOf(res)), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
  res.json({ sessions: rows })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const sessionId = requireField(bodyOf(req)['sessionId'], 'sessionId')
  const deleted = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userIdOf(res))))
    .returning({ id: sessions.id })
  if (deleted.length === 0) throw new HttpError(404, 'session not found')
  if (sessionId === res.locals['sessionId']) res.clearCookie(SESSION_COOKIE, { path: '/' })
  res.json({})
})

authRouter.post('/password-reset/request', async (req, res) => {
  const body = bodyOf(req)
  const email = requireField(body['email'], 'email').trim().toLowerCase()

  // Always 200, so the response does not reveal which emails have accounts.
  const user = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, email)).get()
  if (user) {
    await db.delete(passwordResets).where(and(eq(passwordResets.userId, user.id), isNull(passwordResets.usedAt)))
    const token = randomToken()
    await db.insert(passwordResets).values({
      id: randomBytes(16).toString('hex'),
      tokenHash: sha256(token),
      userId: user.id,
      expiresAt: Date.now() + RESET_TTL_MS,
      createdAt: nowIso(),
    })
    const base = process.env['APP_URL'] ?? 'http://localhost:3000'
    sendMail({
      to: user.email,
      subject: 'Reset your Kram password',
      text: `Use this link to choose a new password. It works for one hour.\n\n${base}/reset-password?token=${token}\n\nIf you did not ask for this, you can ignore this email.\n`,
    })
  }
  res.json({})
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const body = bodyOf(req)
  const token = requireField(body['token'], 'token')
  const pw = rules.password(body['password'])

  const reset = await db
    .select()
    .from(passwordResets)
    .where(
      and(
        eq(passwordResets.tokenHash, sha256(token)),
        isNull(passwordResets.usedAt),
        gt(passwordResets.expiresAt, Date.now()),
      ),
    )
    .get()
  if (!reset) throw new HttpError(400, 'reset link is invalid or expired')

  const passwordHash = await hashPassword(pw)
  await db.transaction(async (tx) => {
    // Claim the token first so two concurrent confirms cannot both succeed.
    const claimed = await tx
      .update(passwordResets)
      .set({ usedAt: nowIso() })
      .where(and(eq(passwordResets.id, reset.id), isNull(passwordResets.usedAt)))
      .returning({ id: passwordResets.id })
    if (claimed.length === 0) throw new HttpError(400, 'reset link is invalid or expired')
    await tx.update(users).set({ passwordHash }).where(eq(users.id, reset.userId))
    // A password reset signs out every session, including any 2FA-pending logins.
    await tx.delete(sessions).where(eq(sessions.userId, reset.userId))
  })
  res.json({})
})
