import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from './config'
import {
  base32, hashPassword, keyedHash, matchTotp, randomToken, safeEqual, seal, sha256, unseal, verifyPassword,
} from './crypto'
import { db } from './db'
import { backupCodes, passwordResets, pendingLogins, sessions, users } from './db/schema'
import { disconnect } from './events'
import { allow, body, fail, forget, length, limit, locked, refund } from './http'
import { sendMail } from './mailer'
import {
  authOf, cookieOptions, endSession, readSession, requireUser, SESSION_COOKIE, startSession, type User,
} from './session'

const CSRF_COOKIE = 'csrf'
const PENDING_COOKIE = 'pending'
const PENDING_MS = 5 * 60_000

// ASCII only, so no look-alike domains, and no characters that could add a mail recipient.
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i

export function parseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  return email.length <= 254 && EMAIL.test(email) ? email.toLowerCase() : null
}

const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && length(value) >= 8 && value.length <= 200

const publicUser = (user: User) => ({ id: user.id, email: user.email })
const sendSafely = (mail: Parameters<typeof sendMail>[0]): void => {
  try {
    sendMail(mail)
  } catch (error) {
    console.error('Sending mail failed', error)
  }
}

// Compared against when the email is unknown, so both cases take the same time.
const dummyHash = await hashPassword(randomToken())

export const authRouter = Router()

const signCsrf = (nonce: string): string => `${nonce}.${keyedHash('csrf', nonce)}`
const validCsrf = (token: unknown): token is string =>
  typeof token === 'string' && safeEqual(token, signCsrf(token.split('.')[0]!))

authRouter.get('/csrf-token', (req, res) => {
  const existing: unknown = req.cookies?.[CSRF_COOKIE]
  const token = validCsrf(existing) ? existing : signCsrf(randomToken())
  res.cookie(CSRF_COOKIE, token, cookieOptions).json({ token })
})

authRouter.use((req, _res, next) => {
  if (req.method === 'POST') {
    const header = req.get('x-csrf-token')
    if (!validCsrf(header) || req.cookies?.[CSRF_COOKIE] !== header) fail(403, 'Invalid CSRF token')
  }
  next()
})

authRouter.post('/signup', async (req, res) => {
  const input = body(req)
  const email = parseEmail(input['email'])
  const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
  if (!email) fail(400, 'A valid email is required')
  if (!name || length(name) > 60 || /\p{Cc}/u.test(name)) fail(400, 'Name must have 1 to 60 characters')
  if (input['acceptTerms'] !== true) fail(400, 'You must accept the terms')
  const password = input['password']
  if (!validPassword(password)) fail(400, 'Password must have 8 to 200 characters')
  limit(`signup:${req.ip}`, 200, 60 * 60_000)

  const [user] = await db.insert(users)
    .values({ id: randomUUID(), email, name, passwordHash: await hashPassword(password), termsAcceptedAt: Date.now() })
    .onConflictDoNothing()
    .returning()
  if (!user) fail(409, 'This email is already taken')
  sendSafely({ to: email, subject: 'Welcome', text: `Hello ${name}, welcome! Your account is ready.` })
  await startSession(req, res, user.id)
  res.status(201).json({ user: publicUser(user) })
})

authRouter.post('/login', async (req, res) => {
  const input = body(req)
  const email = parseEmail(input['email'])
  const password = input['password']
  if (!email || typeof password !== 'string' || password.length > 200) fail(401, 'Wrong email or password')
  const keys = [[`login:${email}:${req.ip}`, 10], [`login:${email}:all`, 50], [`login-ip:${req.ip}`, 100]] as const
  for (const [key, max] of keys) limit(key, max)

  const [found] = await db.select().from(users).where(eq(users.email, email))
  const correct = await verifyPassword(password, found?.passwordHash ?? dummyHash)
  if (!found || !correct) fail(401, 'Wrong email or password')
  for (const [key] of keys) refund(key)

  await locked(async () => {
    // The password may have been reset while we were checking it.
    const [user] = await db.select().from(users).where(eq(users.id, found.id))
    if (!user || user.passwordHash !== found.passwordHash) fail(401, 'Wrong email or password')
    if (!user.totpSecret) {
      await startSession(req, res, user.id)
      res.json({ user: publicUser(user) })
      return
    }
    const old = await readSession(req)
    if (old) await endSession(old.user.id, old.sessionId)
    const token = randomToken()
    await db.insert(pendingLogins).values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + PENDING_MS })
    res.clearCookie(SESSION_COOKIE, cookieOptions)
    res.cookie(PENDING_COOKIE, token, { ...cookieOptions, maxAge: PENDING_MS })
    res.json({ requiresTotp: true })
  })
})

/** Shared by both second steps: finds the pending login, limits guessing, logs in. */
async function secondFactor(req: Request, res: Response, check: (user: User, code: string) => Promise<boolean>) {
  const token: unknown = req.cookies?.[PENDING_COOKIE]
  if (typeof token !== 'string') fail(401, 'Log in with your password first')
  const code = body(req)['code']
  await locked(async () => {
    const tokenHash = sha256(token)
    const [row] = await db.select({ user: users, attempts: pendingLogins.attempts })
      .from(pendingLogins).innerJoin(users, eq(users.id, pendingLogins.userId))
      .where(and(eq(pendingLogins.tokenHash, tokenHash), gt(pendingLogins.expiresAt, Date.now())))
    if (!row || row.attempts >= 5) fail(401, 'Log in with your password again')
    limit(`totp:${row.user.id}`, 10)
    await db.update(pendingLogins).set({ attempts: row.attempts + 1 }).where(eq(pendingLogins.tokenHash, tokenHash))
    if (typeof code !== 'string' || !(await check(row.user, code))) fail(401, 'Wrong code')
    refund(`totp:${row.user.id}`)
    await db.delete(pendingLogins).where(eq(pendingLogins.tokenHash, tokenHash))
    res.clearCookie(PENDING_COOKIE, cookieOptions)
    await startSession(req, res, row.user.id)
    res.json({ user: publicUser(row.user) })
  })
}

authRouter.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const secret = user.totpSecret && unseal('totp', user.totpSecret)
    const step = secret ? matchTotp(secret, code.replace(/\s/g, '')) : null
    if (step === null) return false
    const used = await db.update(users).set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id })
    return used.length === 1
  }))

const hashBackupCode = (code: string): string => keyedHash('backup', code.toUpperCase().replace(/[^A-Z2-7]/g, ''))

authRouter.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const used = await db.delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, hashBackupCode(code))))
      .returning()
    return used.length === 1
  }))

authRouter.post('/totp/setup', requireUser, (_req, res) => {
  const { user } = authOf(res)
  if (user.totpSecret) fail(400, 'Two-factor is already on')
  const secret = base32(randomBytes(20))
  const setupToken = seal('totp-setup', JSON.stringify({ userId: user.id, secret, expiresAt: Date.now() + 10 * 60_000 }))
  res.json({ secret, setupToken })
})

authRouter.post('/totp/enable', requireUser, async (req, res) => {
  const { user } = authOf(res)
  const { setupToken, code } = body(req)
  const opened = typeof setupToken === 'string' ? unseal('totp-setup', setupToken) : null
  const setup = opened ? (JSON.parse(opened) as { userId: string; secret: string; expiresAt: number }) : null
  if (!setup || setup.userId !== user.id || setup.expiresAt < Date.now()) fail(400, 'Set up two-factor again')
  if (typeof code !== 'string' || matchTotp(setup.secret, code.replace(/\s/g, '')) === null) fail(400, 'Wrong code')

  const codes = Array.from({ length: 10 }, () => base32(randomBytes(7)).slice(0, 10))
  await locked(async () => {
    const [current] = await db.select().from(users).where(eq(users.id, user.id))
    if (current!.totpSecret) fail(400, 'Two-factor is already on')
    await db.batch([
      db.update(users).set({ totpSecret: seal('totp', setup.secret) }).where(eq(users.id, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: hashBackupCode(c) }))),
    ])
  })
  res.json({ backupCodes: codes })
})

authRouter.post('/logout', async (req, res) => {
  const auth = await readSession(req)
  if (auth) await endSession(auth.user.id, auth.sessionId)
  const pending: unknown = req.cookies?.[PENDING_COOKIE]
  if (typeof pending === 'string') await db.delete(pendingLogins).where(eq(pendingLogins.tokenHash, sha256(pending)))
  res.clearCookie(SESSION_COOKIE, cookieOptions).clearCookie(PENDING_COOKIE, cookieOptions).json({})
})

authRouter.get('/session', requireUser, (_req, res) => {
  res.json({ user: publicUser(authOf(res).user) })
})

authRouter.get('/sessions', requireUser, async (_req, res) => {
  const rows = await db.select({ id: sessions.id, createdAt: sessions.createdAt }).from(sessions)
    .where(and(eq(sessions.userId, authOf(res).user.id), gt(sessions.expiresAt, Date.now())))
    .orderBy(asc(sessions.createdAt), sql`rowid`)
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

authRouter.post('/sessions/revoke', requireUser, async (req, res) => {
  const { sessionId } = body(req)
  // Another user's session id matches nothing here.
  if (typeof sessionId === 'string') await endSession(authOf(res).user.id, sessionId)
  res.json({})
})

authRouter.post('/password-reset/request', async (req, res) => {
  const email = parseEmail(body(req)['email'])
  limit(`reset-ip:${req.ip}`, 30, 60 * 60_000)
  // The answer is the same whether or not there is an account.
  if (email && allow(`reset:${email}`, 5, 60 * 60_000)) {
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (user) {
      const token = randomToken()
      await db.insert(passwordResets).values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + 60 * 60_000 })
      sendSafely({
        to: user.email,
        subject: 'Reset your password',
        text: `Set a new password within one hour: ${config.appUrl}/reset-password?token=${token}`,
      })
    }
  }
  res.json({})
})

authRouter.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = body(req)
  if (typeof token !== 'string') fail(400, 'Invalid or expired link')
  if (!validPassword(password)) fail(400, 'Password must have 8 to 200 characters')
  limit(`confirm:${req.ip}`, 30)
  const usable = and(eq(passwordResets.tokenHash, sha256(token)), gt(passwordResets.expiresAt, Date.now()))
  const [found] = await db.select().from(passwordResets).where(usable)
  if (!found) fail(400, 'Invalid or expired link')
  const passwordHash = await hashPassword(password)

  await locked(async () => {
    const [reset] = await db.select().from(passwordResets).where(usable)
    if (!reset) fail(400, 'Invalid or expired link') // used in the meantime
    const { userId } = reset
    const [user] = await db.select().from(users).where(eq(users.id, userId))
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
      db.delete(passwordResets).where(eq(passwordResets.userId, userId)),
      db.delete(sessions).where(eq(sessions.userId, userId)),
      db.delete(pendingLogins).where(eq(pendingLogins.userId, userId)),
    ])
    disconnect(userId)
    forget(`login:${user!.email}:`)
  })
  res.json({})
})
