import { Router, type Response } from 'express'
import { and, desc, eq, gt, isNull, lt } from 'drizzle-orm'
import { randomBytes, randomUUID } from 'node:crypto'
import { db } from '../db'
import { backupCodes, passwordResets, sessions, totpSetups, users } from '../db/schema'
import {
  base32Encode,
  decryptSecret,
  encryptSecret,
  hashPassword,
  hmac,
  randomToken,
  verifyPassword,
  verifyTotp,
} from '../crypto'
import { sendMail } from '../mailer'
import { config } from '../config'
import { fail, isUniqueViolation, normalizeEmail, validPassword } from '../http'
import { isTeamEmail } from '../team'
import {
  authOf,
  clearSessionCookie,
  createSession,
  findSession,
  publicUser,
  requireUser,
  setSessionCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type Found,
} from './session'
import { issueCsrf, requireCsrf } from './csrf'

const MINUTE_MS = 60 * 1000
const BACKUP_CODE_COUNT = 8

export const authRouter = Router()

authRouter.get('/csrf-token', (req, res) => {
  res.json({ token: issueCsrf(req, res) })
})

// Every POST under /auth needs the CSRF header.
authRouter.use((req, res, next) => {
  if (req.method === 'POST') return requireCsrf(req, res, next)
  next()
})

authRouter.post('/signup', async (req, res) => {
  const { email, password, name, acceptTerms } = req.body ?? {}
  const normalized = normalizeEmail(email)
  const cleanName = typeof name === 'string' ? name.trim() : ''
  const nameLength = [...cleanName].length
  if (
    !normalized ||
    !validPassword(password) ||
    nameLength < 1 ||
    nameLength > 60 ||
    acceptTerms !== true
  ) {
    return fail(res, 400, 'Need a valid email, a password of 8 to 200 characters, a name of 1 to 60 characters, and accepted terms')
  }

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, normalized)).limit(1)
  if (taken) return fail(res, 409, 'Email already registered')

  const id = randomUUID()
  const now = new Date()
  try {
    await db.insert(users).values({
      id,
      email: normalized,
      name: cleanName,
      passwordHash: await hashPassword(password),
      termsAcceptedAt: now,
      createdAt: now,
    })
  } catch (err) {
    if (isUniqueViolation(err)) return fail(res, 409, 'Email already registered')
    throw err
  }

  await createSession(res, id, false)
  sendMail({ to: normalized, subject: 'Welcome', text: `Hi ${cleanName}, welcome!\n` })
  res.status(201).json({ user: { id, email: normalized } })
})

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {}
  const normalized = normalizeEmail(email)
  if (!normalized || typeof password !== 'string') return fail(res, 401, 'Invalid email or password')

  const [user] = await db.select().from(users).where(eq(users.email, normalized)).limit(1)
  if (!user) {
    await hashPassword(password) // same work as a real check, so timing does not reveal the account
    return fail(res, 401, 'Invalid email or password')
  }
  if (!(await verifyPassword(password, user.passwordHash))) {
    return fail(res, 401, 'Invalid email or password')
  }
  if (user.totpEnabled) {
    await createSession(res, user.id, true)
    res.json({ requiresTotp: true })
    return
  }
  await createSession(res, user.id, false)
  res.json({ user: publicUser(user) })
})

/** Turns a pending session into a logged-in one and refreshes the cookie's lifetime. */
async function completeLogin(res: Response, found: Found): Promise<void> {
  await db
    .update(sessions)
    .set({ pending: false, expiresAt: new Date(Date.now() + SESSION_TTL_MS) })
    .where(eq(sessions.id, found.sessionId))
  setSessionCookie(res, found.token, SESSION_TTL_MS)
}

/** Records a TOTP step as used. Returns false if it was already used or is older. */
async function claimTotpStep(userId: string, step: number): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ totpLastStep: step })
    .where(and(eq(users.id, userId), lt(users.totpLastStep, step)))
    .returning({ id: users.id })
  return rows.length === 1
}

authRouter.post('/totp/verify', async (req, res) => {
  const pending = await findSession(req, true)
  if (!pending || !pending.user.totpEnabled || !pending.user.totpSecretEnc) {
    return fail(res, 401, 'No login in progress')
  }
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : ''
  const step = verifyTotp(decryptSecret(pending.user.totpSecretEnc), code, pending.user.totpLastStep)
  if (step === null || !(await claimTotpStep(pending.user.id, step))) {
    return fail(res, 401, 'Wrong code')
  }
  await completeLogin(res, pending)
  res.json({ user: publicUser(pending.user) })
})

authRouter.post('/totp/backup', async (req, res) => {
  const pending = await findSession(req, true)
  if (!pending || !pending.user.totpEnabled) return fail(res, 401, 'No login in progress')
  const code = typeof req.body?.code === 'string' ? req.body.code.toLowerCase().replace(/[\s-]/g, '') : ''
  if (!/^[0-9a-f]{8}$/.test(code)) return fail(res, 401, 'Wrong code')

  // Claim the code in one statement so it can be used only once.
  const claimed = await db
    .update(backupCodes)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(backupCodes.userId, pending.user.id),
        eq(backupCodes.codeHash, hmac(`backup:${code}`)),
        isNull(backupCodes.usedAt),
      ),
    )
    .returning({ id: backupCodes.id })
  if (claimed.length === 0) return fail(res, 401, 'Wrong code')

  await completeLogin(res, pending)
  res.json({ user: publicUser(pending.user) })
})

authRouter.post('/totp/setup', requireUser, async (_req, res) => {
  const user = authOf(res).user
  if (user.totpEnabled) return fail(res, 400, 'Two-factor is already on')

  const secret = randomBytes(20)
  const setupToken = randomToken()
  await db.delete(totpSetups).where(eq(totpSetups.userId, user.id))
  await db.insert(totpSetups).values({
    tokenHash: hmac(`setup:${setupToken}`),
    userId: user.id,
    secretEnc: encryptSecret(secret),
    expiresAt: new Date(Date.now() + 10 * MINUTE_MS),
  })
  res.json({ secret: base32Encode(secret), setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const user = authOf(res).user
  if (user.totpEnabled) return fail(res, 400, 'Two-factor is already on')

  const { setupToken, code } = req.body ?? {}
  if (typeof setupToken !== 'string' || typeof code !== 'string') {
    return fail(res, 400, 'setupToken and code are required')
  }
  const [setup] = await db
    .select()
    .from(totpSetups)
    .where(
      and(
        eq(totpSetups.tokenHash, hmac(`setup:${setupToken}`)),
        eq(totpSetups.userId, user.id),
        gt(totpSetups.expiresAt, new Date()),
      ),
    )
    .limit(1)
  if (!setup) return fail(res, 400, 'Setup expired or invalid, start again')

  const step = verifyTotp(decryptSecret(setup.secretEnc), code.trim(), 0)
  if (step === null) return fail(res, 400, 'Wrong code')

  const plainCodes = Array.from({ length: BACKUP_CODE_COUNT }, () => randomBytes(4).toString('hex'))
  await db.delete(backupCodes).where(eq(backupCodes.userId, user.id))
  await db.insert(backupCodes).values(
    plainCodes.map((c) => ({ id: randomUUID(), userId: user.id, codeHash: hmac(`backup:${c}`), usedAt: null })),
  )
  await db
    .update(users)
    .set({ totpSecretEnc: setup.secretEnc, totpEnabled: true, totpLastStep: step })
    .where(eq(users.id, user.id))
  await db.delete(totpSetups).where(eq(totpSetups.tokenHash, setup.tokenHash))

  res.json({ backupCodes: plainCodes.map((c) => `${c.slice(0, 4)}-${c.slice(4)}`) })
})

authRouter.post('/logout', async (req, res) => {
  const token: unknown = req.cookies?.[SESSION_COOKIE]
  if (typeof token === 'string') {
    await db.delete(sessions).where(eq(sessions.tokenHash, hmac(token)))
  }
  clearSessionCookie(res)
  res.json({ ok: true })
})

authRouter.get('/session', requireUser, (_req, res) => {
  res.json({ user: publicUser(authOf(res).user) })
})

authRouter.get('/sessions', requireUser, async (_req, res) => {
  const user = authOf(res).user
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, new Date())))
    .orderBy(desc(sessions.createdAt))
  res.json({ sessions: rows })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const sessionId = req.body?.sessionId
  if (typeof sessionId !== 'string') return fail(res, 400, 'sessionId is required')
  const user = authOf(res).user
  const removed = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
    .returning({ id: sessions.id })
  if (removed.length === 0) return fail(res, 404, 'No such session')
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  if (email) {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    if (user) {
      const token = randomToken()
      await db.insert(passwordResets).values({
        tokenHash: hmac(`reset:${token}`),
        userId: user.id,
        expiresAt: new Date(Date.now() + 60 * MINUTE_MS),
        usedAt: null,
      })
      sendMail({
        to: email,
        subject: 'Reset your password',
        text: `Reset your password here: ${config.appUrl}/reset-password?token=${token}\n`,
      })
    }
  }
  // Same answer whether or not the account exists.
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = req.body ?? {}
  if (typeof token !== 'string' || !validPassword(password)) {
    return fail(res, 400, 'Need a token and a password of 8 to 200 characters')
  }
  const now = new Date()
  const claimed = await db
    .update(passwordResets)
    .set({ usedAt: now })
    .where(
      and(
        eq(passwordResets.tokenHash, hmac(`reset:${token}`)),
        isNull(passwordResets.usedAt),
        gt(passwordResets.expiresAt, now),
      ),
    )
    .returning({ userId: passwordResets.userId })
  if (claimed.length === 0) return fail(res, 400, 'Bad or expired token')

  const userId = claimed[0]!.userId
  await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, userId))
  // A reset logs the account out everywhere.
  await db.delete(sessions).where(eq(sessions.userId, userId))
  res.json({ ok: true })
})
