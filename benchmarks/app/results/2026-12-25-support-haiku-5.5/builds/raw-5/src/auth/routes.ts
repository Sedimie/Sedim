import express from 'express'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import { randomBytes } from 'node:crypto'
import { db } from '../db'
import { backupCodes, passwordResets, sessions, users } from '../db/schema'
import { sendMail } from '../mailer'
import { config } from '../config'
import { asString, bodyOf, HttpError, isUniqueError, normalizeEmail, userDto } from '../http'
import { closeSession } from '../chat/events'
import {
  base32Encode,
  backupCodeHash,
  decryptSecret,
  DUMMY_HASH,
  encryptSecret,
  hashPassword,
  normalizeBackupCode,
  randomToken,
  safeEqualStr,
  sha256,
  verifyPassword,
  verifyTotp,
} from './crypto'
import {
  clearSessionCookie,
  completePendingSession,
  destroySession,
  loadSession,
  requireUser,
  registerPendingFailure,
  startSession,
  type AuthContext,
} from './session'

const CSRF_COOKIE = 'csrf'
const PASSWORD_MIN = 8
const PASSWORD_MAX = 256
const RESET_TTL_MS = 60 * 60 * 1000
const SETUP_TTL_MS = 10 * 60 * 1000

function checkPassword(v: unknown): string {
  const password = typeof v === 'string' ? v : ''
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new HttpError(400, `password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`)
  }
  return password
}

function formatBackupCode(bytes: Buffer): string {
  const code = base32Encode(bytes)
  return `${code.slice(0, 5)}-${code.slice(5)}`
}

export const authRouter = express.Router()

// Every POST under /auth must echo the CSRF cookie in the x-csrf-token header.
authRouter.use((req, _res, next) => {
  if (req.method !== 'POST') return next()
  const cookie: unknown = req.cookies?.[CSRF_COOKIE]
  const header = req.get('x-csrf-token')
  if (typeof cookie !== 'string' || typeof header !== 'string' || !safeEqualStr(cookie, header)) {
    return next(new HttpError(403, 'missing or invalid csrf token'))
  }
  next()
})

authRouter.get('/csrf-token', (_req, res) => {
  const token = randomToken(32)
  res.cookie(CSRF_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: config.isProd, path: '/' })
  res.json({ token })
})

authRouter.post('/signup', async (req, res) => {
  const b = bodyOf(req)
  const email = normalizeEmail(b.email)
  if (!email) throw new HttpError(400, 'invalid email')
  const password = checkPassword(b.password)
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  const nameLength = [...name].length
  if (nameLength < 1 || nameLength > 60) throw new HttpError(400, 'name must be 1 to 60 characters')
  if (b.acceptTerms !== true) throw new HttpError(400, 'you must accept the terms')

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (taken) throw new HttpError(409, 'email already taken')

  const passwordHash = await hashPassword(password)
  const [user] = await db
    .insert(users)
    .values({ email, name, passwordHash, createdAt: Date.now() })
    .returning()
    .catch((e: unknown) => {
      if (isUniqueError(e)) throw new HttpError(409, 'email already taken')
      throw e
    })

  sendMail({ to: user.email, subject: 'Welcome', text: `Hi ${user.name}, welcome!` })
  await startSession(req, res, user.id, false)
  res.status(201).json({ user: userDto(user) })
})

authRouter.post('/login', async (req, res) => {
  const b = bodyOf(req)
  const email = normalizeEmail(b.email)
  if (typeof b.password !== 'string') throw new HttpError(400, 'password is required')
  const [user] = email
    ? await db.select().from(users).where(eq(users.email, email)).limit(1)
    : []
  // Always run the hash so the response time does not reveal whether the email exists.
  const ok = await verifyPassword(b.password, user ? user.passwordHash : DUMMY_HASH)
  if (!user || !ok) throw new HttpError(401, 'invalid email or password')

  if (user.totpEnabled) {
    await startSession(req, res, user.id, true)
    res.json({ requiresTotp: true })
    return
  }
  await startSession(req, res, user.id, false)
  res.json({ user: userDto(user) })
})

authRouter.post('/totp/verify', async (req, res) => {
  const ctx = await loadSession(req)
  if (!ctx || !ctx.session.pending) throw new HttpError(401, 'no login in progress')
  const user = ctx.user
  if (!user.totpEnabled || !user.totpSecretEnc) throw new HttpError(401, 'two-factor is not on')

  const secret = Buffer.from(decryptSecret(user.totpSecretEnc), 'base64')
  const step = verifyTotp(secret, asString(bodyOf(req).code), user.totpLastStep)
  if (step === null) {
    await registerPendingFailure(res, ctx)
    throw new HttpError(401, 'invalid code')
  }
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
  await completePendingSession(ctx)
  res.json({ user: userDto(user) })
})

authRouter.post('/totp/backup', async (req, res) => {
  const ctx = await loadSession(req)
  if (!ctx || !ctx.session.pending) throw new HttpError(401, 'no login in progress')
  const user = ctx.user
  if (!user.totpEnabled) throw new HttpError(401, 'two-factor is not on')

  const hash = backupCodeHash(normalizeBackupCode(asString(bodyOf(req).code)))
  const unused = await db
    .select()
    .from(backupCodes)
    .where(and(eq(backupCodes.userId, user.id), isNull(backupCodes.usedAt)))
  const match = unused.find((row) => safeEqualStr(row.codeHash, hash))
  if (!match) {
    await registerPendingFailure(res, ctx)
    throw new HttpError(401, 'invalid code')
  }
  // Claim the code atomically so two requests cannot both use it.
  const claimed = await db
    .update(backupCodes)
    .set({ usedAt: Date.now() })
    .where(and(eq(backupCodes.id, match.id), isNull(backupCodes.usedAt)))
    .returning({ id: backupCodes.id })
  if (claimed.length === 0) throw new HttpError(401, 'invalid code')

  await completePendingSession(ctx)
  res.json({ user: userDto(user) })
})

authRouter.post('/totp/setup', requireUser, async (req, res) => {
  const user = req.auth!.user
  if (user.totpEnabled) throw new HttpError(400, 'two-factor is already on')

  const secret = randomBytes(20)
  const setupToken = randomToken(32)
  await db
    .update(users)
    .set({
      totpSetupSecretEnc: encryptSecret(secret.toString('base64')),
      totpSetupTokenHash: sha256(setupToken),
      totpSetupExpiresAt: Date.now() + SETUP_TTL_MS,
    })
    .where(eq(users.id, user.id))
  res.json({ secret: base32Encode(secret), setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const user = req.auth!.user
  if (user.totpEnabled) throw new HttpError(400, 'two-factor is already on')
  const b = bodyOf(req)
  const setupToken = asString(b.setupToken)
  const code = asString(b.code)

  const pendingSecret = user.totpSetupSecretEnc
  const pendingHash = user.totpSetupTokenHash
  if (
    !pendingSecret ||
    !pendingHash ||
    !user.totpSetupExpiresAt ||
    user.totpSetupExpiresAt < Date.now() ||
    !setupToken ||
    !safeEqualStr(pendingHash, sha256(setupToken))
  ) {
    throw new HttpError(400, 'setup expired or invalid, start again')
  }

  const secret = Buffer.from(decryptSecret(pendingSecret), 'base64')
  const step = verifyTotp(secret, code, 0)
  if (step === null) throw new HttpError(400, 'wrong code')

  const codes = Array.from({ length: 10 }, () => formatBackupCode(randomBytes(6)))
  await db.transaction(async (tx) => {
    const claimed = await tx
      .update(users)
      .set({
        totpEnabled: true,
        totpSecretEnc: pendingSecret,
        totpLastStep: step,
        totpSetupSecretEnc: null,
        totpSetupTokenHash: null,
        totpSetupExpiresAt: null,
      })
      .where(
        and(
          eq(users.id, user.id),
          eq(users.totpSetupTokenHash, pendingHash),
          eq(users.totpEnabled, false),
        ),
      )
      .returning({ id: users.id })
    if (claimed.length === 0) throw new HttpError(400, 'setup expired or invalid, start again')

    await tx.delete(backupCodes).where(eq(backupCodes.userId, user.id))
    await tx
      .insert(backupCodes)
      .values(codes.map((code) => ({ userId: user.id, codeHash: backupCodeHash(code) })))
  })
  res.json({ backupCodes: codes })
})

authRouter.post('/logout', async (req, res) => {
  const ctx = await loadSession(req)
  if (ctx) await destroySession(ctx.session.id)
  clearSessionCookie(res)
  res.json({ ok: true })
})

authRouter.get('/session', requireUser, (req, res) => {
  res.json({ user: userDto(req.auth!.user) })
})

authRouter.get('/sessions', requireUser, async (req, res) => {
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, req.auth!.user.id),
        eq(sessions.pending, false),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
    .orderBy(desc(sessions.createdAt))
  res.json({ sessions: rows })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const auth: AuthContext = req.auth!
  const sessionId = asString(bodyOf(req).sessionId)
  const [row] = sessionId
    ? await db
        .select({ id: sessions.id })
        .from(sessions)
        .where(
          and(
            eq(sessions.id, sessionId),
            eq(sessions.userId, auth.user.id),
            eq(sessions.pending, false),
          ),
        )
        .limit(1)
    : []
  if (!row) throw new HttpError(404, 'session not found')

  await destroySession(row.id)
  if (row.id === auth.session.id) clearSessionCookie(res)
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(bodyOf(req).email)
  if (email) {
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
    if (user) {
      const token = randomToken(32)
      await db.insert(passwordResets).values({
        tokenHash: sha256(token),
        userId: user.id,
        expiresAt: Date.now() + RESET_TTL_MS,
      })
      sendMail({
        to: user.email,
        subject: 'Reset your password',
        text: `Reset your password here: ${config.appUrl}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`,
      })
    }
  }
  // Same answer whether or not the account exists.
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const b = bodyOf(req)
  const token = asString(b.token)
  const password = checkPassword(b.password)

  const now = Date.now()
  const [row] = token
    ? await db
        .select()
        .from(passwordResets)
        .where(
          and(
            eq(passwordResets.tokenHash, sha256(token)),
            isNull(passwordResets.usedAt),
            gt(passwordResets.expiresAt, now),
          ),
        )
        .limit(1)
    : []
  if (!row) throw new HttpError(400, 'invalid or expired token')

  const claimed = await db
    .update(passwordResets)
    .set({ usedAt: now })
    .where(and(eq(passwordResets.tokenHash, row.tokenHash), isNull(passwordResets.usedAt)))
    .returning({ tokenHash: passwordResets.tokenHash })
  if (claimed.length === 0) throw new HttpError(400, 'invalid or expired token')

  const passwordHash = await hashPassword(password)
  const userSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, row.userId))
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, row.userId))
    // A reset logs out every session, including any half-finished logins.
    await tx.delete(sessions).where(eq(sessions.userId, row.userId))
  })
  for (const s of userSessions) closeSession(s.id)

  res.json({ ok: true })
})
