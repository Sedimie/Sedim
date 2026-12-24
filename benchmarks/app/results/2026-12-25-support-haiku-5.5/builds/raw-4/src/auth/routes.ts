import { Router, type Request, type Response } from 'express'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { db } from '../db'
import { backupCodes, passwordResets, sessions, totpSetups, users } from '../db/schema'
import { config } from '../config'
import { sendMail } from '../mailer'
import {
  badRequest,
  isValidEmail,
  normalizeEmail,
  NAME_MAX,
  PASSWORD_MAX,
  PASSWORD_MIN,
} from '../rules'
import {
  hashPassword,
  matchTotp,
  newBackupCode,
  newTotpSecret,
  normalizeBackupCode,
  randomToken,
  tokenDigest,
  verifyPassword,
  safeEqual,
} from '../security'
import { closeStreamsFor } from '../chat/events'
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  clearSessionCookie,
  createSession,
  deleteSession,
  loadPendingUser,
  newCsrfToken,
  requireUser,
  toAuthUser,
} from './session'

const TOTP_MAX_FAILURES = 5
const SETUP_TTL_MS = 15 * 60 * 1000
const RESET_TTL_MS = 60 * 60 * 1000
const BACKUP_CODE_COUNT = 10

type Body = Record<string, unknown>

function bodyOf(req: Request): Body {
  return (req.body ?? {}) as Body
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function checkPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < PASSWORD_MIN || value.length > PASSWORD_MAX) {
    badRequest(`password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`)
  }
  return value
}

// Double-submit CSRF check for every POST under /auth.
function requireCsrf(req: Request, res: Response, next: () => void) {
  if (req.method !== 'POST') return next()
  const header = req.get('x-csrf-token')
  const cookie = req.cookies?.[CSRF_COOKIE]
  if (typeof header !== 'string' || typeof cookie !== 'string' || !header || !safeEqual(header, cookie)) {
    res.status(403).json({ error: 'bad csrf token' })
    return
  }
  next()
}

/** Marks a pending (password-checked) session as fully logged in. */
async function completeLogin(sessionId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ pending: false, expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 })
    .where(eq(sessions.id, sessionId))
}

/** A dummy hash so unknown emails cost the same time as known ones. */
let dummyHash: Promise<string> | null = null
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomToken())
  return dummyHash
}

export const authRouter = Router()

authRouter.use(requireCsrf)

authRouter.get('/csrf-token', (_req, res) => {
  res.json({ token: newCsrfToken(res) })
})

authRouter.post('/signup', async (req, res) => {
  const body = bodyOf(req)
  const email = normalizeEmail(str(body['email']) ?? '')
  const name = (str(body['name']) ?? '').trim()
  if (!isValidEmail(email)) badRequest('invalid email')
  if (name.length < 1 || [...name].length > NAME_MAX) badRequest(`name must be 1 to ${NAME_MAX} characters`)
  if (body['acceptTerms'] !== true) badRequest('you must accept the terms')
  const password = checkPassword(body['password'])

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (existing) {
    res.status(409).json({ error: 'email taken' })
    return
  }

  let user: { id: number; email: string; name: string }
  try {
    const [row] = await db
      .insert(users)
      .values({
        email,
        name,
        passwordHash: await hashPassword(password),
        createdAt: Date.now(),
      })
      .returning({ id: users.id, email: users.email, name: users.name })
    user = row!
  } catch (err) {
    // Lost a race with another signup for the same email.
    if (String(err).includes('UNIQUE')) {
      res.status(409).json({ error: 'email taken' })
      return
    }
    throw err
  }

  await createSession(res, user.id, false)
  sendMail({
    to: user.email,
    subject: 'Welcome',
    text: `Hi ${user.name}, welcome! Your account is ready.`,
  })
  res.status(201).json({ user: { id: user.id, email: user.email } })
})

authRouter.post('/login', async (req, res) => {
  const body = bodyOf(req)
  const email = normalizeEmail(str(body['email']) ?? '')
  const password = str(body['password']) ?? ''

  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  const ok = await verifyPassword(password, user ? user.passwordHash : await getDummyHash())
  if (!user || !ok) {
    res.status(401).json({ error: 'wrong email or password' })
    return
  }

  if (user.totpEnabled) {
    await createSession(res, user.id, true)
    res.json({ requiresTotp: true })
    return
  }
  await createSession(res, user.id, false)
  res.json({ user: toAuthUser(user) })
})

/** Shared by /totp/verify and /totp/backup: count a failure, and drop the pending login after too many. */
async function failPending(sessionId: string): Promise<void> {
  const [row] = await db
    .update(sessions)
    .set({ failedTotp: sql`${sessions.failedTotp} + 1` })
    .where(eq(sessions.id, sessionId))
    .returning({ failedTotp: sessions.failedTotp })
  if (row && row.failedTotp >= TOTP_MAX_FAILURES) {
    await deleteSession(sessionId)
  }
}

authRouter.post('/totp/verify', async (req, res) => {
  const pending = await loadPendingUser(req)
  const code = str(bodyOf(req)['code']) ?? ''
  if (!pending) {
    res.status(401).json({ error: 'no login in progress' })
    return
  }
  const [user] = await db.select().from(users).where(eq(users.id, pending.user.id)).limit(1)
  const step = user?.totpSecret ? matchTotp(user.totpSecret, code) : null
  if (!user || step === null || (user.totpLastStep !== null && step <= user.totpLastStep)) {
    await failPending(pending.id)
    res.status(401).json({ error: 'wrong code' })
    return
  }
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
  await completeLogin(pending.id)
  res.json({ user: toAuthUser(user) })
})

authRouter.post('/totp/backup', async (req, res) => {
  const pending = await loadPendingUser(req)
  const code = normalizeBackupCode(str(bodyOf(req)['code']) ?? '')
  if (!pending) {
    res.status(401).json({ error: 'no login in progress' })
    return
  }
  const deleted = code
    ? await db
        .delete(backupCodes)
        .where(
          and(eq(backupCodes.userId, pending.user.id), eq(backupCodes.codeHash, tokenDigest(code))),
        )
        .returning({ id: backupCodes.id })
    : []
  if (deleted.length === 0) {
    await failPending(pending.id)
    res.status(401).json({ error: 'wrong backup code' })
    return
  }
  await completeLogin(pending.id)
  res.json({ user: toAuthUser(pending.user) })
})

authRouter.post('/totp/setup', requireUser, async (req, res) => {
  const me = req.user!
  const [user] = await db.select().from(users).where(eq(users.id, me.id)).limit(1)
  if (!user) {
    res.status(401).json({ error: 'not logged in' })
    return
  }
  if (user.totpEnabled) {
    badRequest('two-factor is already on')
  }
  const secret = newTotpSecret()
  const setupToken = randomToken()
  await db.delete(totpSetups).where(eq(totpSetups.userId, me.id))
  await db.insert(totpSetups).values({
    id: tokenDigest(setupToken),
    userId: me.id,
    secret,
    expiresAt: Date.now() + SETUP_TTL_MS,
  })
  res.json({ secret, setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const me = req.user!
  const body = bodyOf(req)
  const setupToken = str(body['setupToken']) ?? ''
  const code = str(body['code']) ?? ''

  const [setup] = await db
    .select()
    .from(totpSetups)
    .where(
      and(
        eq(totpSetups.id, tokenDigest(setupToken)),
        eq(totpSetups.userId, me.id),
        gt(totpSetups.expiresAt, Date.now()),
      ),
    )
    .limit(1)
  if (!setup) badRequest('setup expired, start again')
  // Confirming setup is not a login, so the code is not marked as used here.
  if (matchTotp(setup.secret, code) === null) badRequest('wrong code')

  const backupList = Array.from({ length: BACKUP_CODE_COUNT }, () => newBackupCode())
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ totpSecret: setup.secret, totpEnabled: true, totpLastStep: null })
      .where(eq(users.id, me.id))
    await tx.delete(backupCodes).where(eq(backupCodes.userId, me.id))
    await tx.insert(backupCodes).values(
      backupList.map((c) => ({ userId: me.id, codeHash: tokenDigest(normalizeBackupCode(c)) })),
    )
    await tx.delete(totpSetups).where(eq(totpSetups.id, setup.id))
  })
  res.json({ backupCodes: backupList })
})

authRouter.post('/logout', async (req, res) => {
  const token = req.cookies?.[SESSION_COOKIE]
  if (typeof token === 'string' && token) {
    const id = tokenDigest(token)
    await deleteSession(id)
    closeStreamsFor({ sessionId: id })
  }
  clearSessionCookie(res)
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
        gt(sessions.expiresAt, Date.now()),
      ),
    )
  res.json({
    sessions: rows.map((r) => ({ id: r.id, createdAt: new Date(r.createdAt).toISOString() })),
  })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const sessionId = str(bodyOf(req)['sessionId'])
  if (!sessionId) badRequest('sessionId is required')
  await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, req.user!.id)))
  closeStreamsFor({ sessionId })
  res.json({ ok: true })
})

authRouter.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(str(bodyOf(req)['email']) ?? '')
  const [user] = isValidEmail(email)
    ? await db.select().from(users).where(eq(users.email, email)).limit(1)
    : []
  if (user) {
    const token = randomToken()
    await db.insert(passwordResets).values({
      tokenHash: tokenDigest(token),
      userId: user.id,
      expiresAt: Date.now() + RESET_TTL_MS,
    })
    sendMail({
      to: user.email,
      subject: 'Reset your password',
      text: `Reset your password with this link (valid for one hour):\n${config.publicUrl}/reset-password?token=${token}`,
    })
  }
  // Same answer whether or not the account exists.
  res.json({ ok: true })
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const body = bodyOf(req)
  const token = str(body['token']) ?? ''
  const password = checkPassword(body['password'])

  const [reset] = await db
    .select()
    .from(passwordResets)
    .where(
      and(
        eq(passwordResets.tokenHash, tokenDigest(token)),
        isNull(passwordResets.usedAt),
        gt(passwordResets.expiresAt, Date.now()),
      ),
    )
    .limit(1)
  if (!reset) badRequest('bad or expired token')

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash: await hashPassword(password) })
      .where(eq(users.id, reset.userId))
    await tx
      .update(passwordResets)
      .set({ usedAt: Date.now() })
      .where(eq(passwordResets.userId, reset.userId))
    // A reset signs the account out everywhere.
    await tx.delete(sessions).where(eq(sessions.userId, reset.userId))
  })
  closeStreamsFor({ userId: reset.userId })
  res.json({ ok: true })
})
