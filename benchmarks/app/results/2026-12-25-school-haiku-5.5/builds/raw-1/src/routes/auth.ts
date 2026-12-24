import { randomBytes } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import {
  config,
  PASSWORD_RESET_TTL_MS,
  PENDING_LOGIN_MAX_ATTEMPTS,
  PENDING_LOGIN_TTL_MS,
  TOTP_SETUP_TTL_MS,
} from '../config.js'
import { db } from '../db/index.js'
import {
  backupCodes,
  classes,
  passwordResets,
  pendingLogins,
  sessions,
  totpSetups,
  users,
} from '../db/schema.js'
import { hashPassword, randomToken, safeEqual, sha256, verifyPassword } from '../lib/crypto.js'
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/http.js'
import { base32Encode, newTotpSecret, verifyTotp } from '../lib/totp.js'
import { parseEmail, parseName, parsePassword, parseString } from '../lib/validate.js'
import { sendMail } from '../mailer.js'
import {
  clearSessionCookie,
  csrfCheck,
  currentUser,
  endSessions,
  issueCsrfToken,
  publicUser,
  startSession,
} from '../middleware/session.js'

export const authRouter = Router()

const PENDING_COOKIE = 'pending'

authRouter.get('/csrf-token', (_req, res) => {
  res.json({ token: issueCsrfToken(res) })
})

authRouter.use(csrfCheck)

// ---------------------------------------------------------------- signup / login

authRouter.post('/signup', async (req, res) => {
  const body = req.body ?? {}
  const email = parseEmail(body.email)
  const password = parsePassword(body.password)
  const name = parseName(body.name)
  const code = parseString(body.code, 'code')

  let role: 'teacher' | 'student'
  let classId: number | null = null
  if (safeEqual(code, config.teacherCode)) {
    role = 'teacher'
  } else {
    const [cls] = await db.select().from(classes).where(eq(classes.code, code)).limit(1)
    if (!cls) throw forbidden('Unknown code')
    role = 'student'
    classId = cls.id
  }

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (taken) throw conflict('Email is already in use')

  const [user] = await db
    .insert(users)
    .values({ email, passwordHash: await hashPassword(password), name, role, classId })
    .returning()
  await startSession(res, user!.id)
  res.status(201).json({ user: publicUser(user!) })
})

authRouter.post('/login', async (req, res) => {
  const body = req.body ?? {}
  const email = parseString(body.email, 'email').trim().toLowerCase()
  const password = parseString(body.password, 'password')

  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    throw unauthorized('Wrong email or password')
  }

  if (user.totpEnabled) {
    const token = randomToken(32)
    await db.insert(pendingLogins).values({
      token,
      userId: user.id,
      attempts: 0,
      expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
    })
    res.cookie(PENDING_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.secureCookies,
      path: '/',
      maxAge: PENDING_LOGIN_TTL_MS,
    })
    res.json({ requiresTotp: true })
    return
  }

  await startSession(res, user.id)
  res.json({ user: publicUser(user) })
})

// ---------------------------------------------------------------- second login step

/** The login waiting for a second factor, from the pending cookie. */
async function pendingLogin(req: Request) {
  const token = req.cookies?.[PENDING_COOKIE]
  if (typeof token !== 'string') throw unauthorized('No login in progress')

  const [pending] = await db.select().from(pendingLogins).where(eq(pendingLogins.token, token)).limit(1)
  if (!pending || pending.expiresAt <= Date.now() || pending.attempts >= PENDING_LOGIN_MAX_ATTEMPTS) {
    if (pending) await db.delete(pendingLogins).where(eq(pendingLogins.token, token))
    throw unauthorized('Login expired, sign in again')
  }
  const [user] = await db.select().from(users).where(eq(users.id, pending.userId)).limit(1)
  if (!user) throw unauthorized('Login expired, sign in again')
  return { token, pending, user }
}

async function failPendingAttempt(token: string, attempts: number): Promise<void> {
  await db
    .update(pendingLogins)
    .set({ attempts: attempts + 1 })
    .where(eq(pendingLogins.token, token))
}

async function completePendingLogin(res: Response, token: string, userId: number) {
  await db.delete(pendingLogins).where(eq(pendingLogins.token, token))
  res.clearCookie(PENDING_COOKIE, { path: '/', sameSite: 'strict', secure: config.secureCookies })
  await startSession(res, userId)
}

authRouter.post('/totp/verify', async (req, res) => {
  const { token, pending, user } = await pendingLogin(req)
  const code = parseString(req.body?.code, 'code')
  if (!user.totpEnabled || !user.totpSecret) throw unauthorized('Two-factor is not on')

  const step = verifyTotp(user.totpSecret, code, user.totpLastStep)
  if (step === null) {
    await failPendingAttempt(token, pending.attempts)
    throw unauthorized('Wrong code')
  }
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
  await completePendingLogin(res, token, user.id)
  res.json({ user: publicUser(user) })
})

authRouter.post('/totp/backup', async (req, res) => {
  const { token, pending, user } = await pendingLogin(req)
  const code = parseString(req.body?.code, 'code').replace(/[\s-]/g, '').toUpperCase()

  const [row] = await db
    .update(backupCodes)
    .set({ usedAt: Date.now() })
    .where(
      and(
        eq(backupCodes.userId, user.id),
        eq(backupCodes.codeHash, sha256(code)),
        isNull(backupCodes.usedAt),
      ),
    )
    .returning({ id: backupCodes.id })
  if (!row) {
    await failPendingAttempt(token, pending.attempts)
    throw unauthorized('Wrong code')
  }
  await completePendingLogin(res, token, user.id)
  res.json({ user: publicUser(user) })
})

// ---------------------------------------------------------------- two-factor setup

authRouter.post('/totp/setup', async (req, res) => {
  const me = currentUser(req)
  if (me.totpEnabled) throw conflict('Two-factor is already on')

  const secret = newTotpSecret()
  const setupToken = randomToken(32)
  await db.delete(totpSetups).where(eq(totpSetups.userId, me.id))
  await db.insert(totpSetups).values({
    token: setupToken,
    userId: me.id,
    secret,
    expiresAt: Date.now() + TOTP_SETUP_TTL_MS,
  })
  const label = encodeURIComponent(`Klassenraum:${me.email}`)
  res.json({
    secret,
    setupToken,
    otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=Klassenraum&algorithm=SHA1&digits=6&period=30`,
  })
})

authRouter.post('/totp/enable', async (req, res) => {
  const me = currentUser(req)
  const setupToken = parseString(req.body?.setupToken, 'setupToken')
  const code = parseString(req.body?.code, 'code')

  const [setup] = await db
    .select()
    .from(totpSetups)
    .where(and(eq(totpSetups.token, setupToken), eq(totpSetups.userId, me.id)))
    .limit(1)
  if (!setup || setup.expiresAt <= Date.now()) throw badRequest('Setup not found or expired')
  if (me.totpEnabled) throw conflict('Two-factor is already on')

  const step = verifyTotp(setup.secret, code, null)
  if (step === null) throw badRequest('Wrong code')

  const codes = Array.from({ length: 8 }, () => base32Encode(randomBytes(8)).slice(0, 10))
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ totpSecret: setup.secret, totpEnabled: true, totpLastStep: step })
      .where(eq(users.id, me.id))
    await tx.delete(totpSetups).where(eq(totpSetups.userId, me.id))
    await tx.delete(backupCodes).where(eq(backupCodes.userId, me.id))
    await tx.insert(backupCodes).values(codes.map((c) => ({ userId: me.id, codeHash: sha256(c) })))
  })
  res.json({ backupCodes: codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`) })
})

// ---------------------------------------------------------------- session

authRouter.post('/logout', async (req, res) => {
  if (req.sessionId) await endSessions([req.sessionId])
  clearSessionCookie(res)
  res.json({ ok: true })
})

authRouter.get('/session', (req, res) => {
  res.json({ user: publicUser(currentUser(req)) })
})

authRouter.get('/sessions', async (req, res) => {
  const me = currentUser(req)
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, me.id), gt(sessions.expiresAt, Date.now())))
    .orderBy(desc(sessions.createdAt))
  res.json({
    sessions: rows.map((s) => ({
      id: s.id,
      createdAt: new Date(s.createdAt).toISOString(),
      current: s.id === req.sessionId,
    })),
  })
})

authRouter.post('/sessions/revoke', async (req, res) => {
  const me = currentUser(req)
  const sessionId = parseString(req.body?.sessionId, 'sessionId')
  const [row] = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, me.id)))
    .limit(1)
  if (!row) throw notFound('Session not found')

  await endSessions([row.id])
  if (row.id === req.sessionId) clearSessionCookie(res)
  res.json({ ok: true })
})

// ---------------------------------------------------------------- password reset

authRouter.post('/password-reset/request', async (req, res) => {
  const email = parseEmail(req.body?.email)
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (user) {
    const token = randomToken(32)
    await db.insert(passwordResets).values({
      tokenHash: sha256(token),
      userId: user.id,
      expiresAt: Date.now() + PASSWORD_RESET_TTL_MS,
    })
    sendMail({
      to: user.email,
      subject: 'Reset your password',
      text: `Reset your password with this link (valid for one hour):\n${config.appUrl}/reset-password?token=${token}\n`,
    })
  }
  // Same answer whether or not the account exists.
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const token = parseString(req.body?.token, 'token')
  const password = parsePassword(req.body?.password)

  const [reset] = await db
    .select()
    .from(passwordResets)
    .where(eq(passwordResets.tokenHash, sha256(token)))
    .limit(1)
  if (!reset || reset.usedAt !== null || reset.expiresAt <= Date.now()) {
    throw badRequest('Token is not valid')
  }

  const passwordHash = await hashPassword(password)
  const userSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, reset.userId))
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, reset.userId))
    await tx.update(passwordResets).set({ usedAt: Date.now() }).where(eq(passwordResets.tokenHash, reset.tokenHash))
  })
  // A new password ends every existing session of the account.
  await endSessions(userSessions.map((s) => s.id))
  res.json({ ok: true })
})
