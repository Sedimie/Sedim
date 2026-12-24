import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, gt } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { db } from './db/index'
import { backupCodes, passwordResets, pendingLogins, sessions, totpSetups, users } from './db/schema'
import { closeStreams } from './events'
import {
  allow, body, checkPassword, decrypt, encrypt, fail, forget, hashPassword, hmac,
  length, locked, randomToken, safeEqual, str,
} from './lib'
import { sendMail } from './mailer'
import {
  SESSION_COOKIE, cookieOptions, currentSession, endSession, requireSession, startSession,
} from './session'
import { matchStep, newSecret } from './totp'
import { normalizeEmail } from './users'

const CSRF_COOKIE = 'kram_csrf'
const PENDING_COOKIE = 'kram_2fa'
const MINUTE = 60_000
const PENDING_MS = 5 * MINUTE
const SETUP_MS = 10 * MINUTE
const RESET_MS = 60 * MINUTE
const COUNTRIES = ['DE', 'AT', 'CH'] as const

export const auth = Router()

const signCsrf = (nonce: string) => `${nonce}.${hmac('csrf', nonce)}`
const validCsrf = (token: string) => safeEqual(signCsrf(token.split('.')[0]!), token)

auth.get('/csrf-token', (req, res) => {
  const existing: unknown = req.cookies?.[CSRF_COOKIE]
  const token = typeof existing === 'string' && validCsrf(existing) ? existing : signCsrf(randomToken())
  res.cookie(CSRF_COOKIE, token, cookieOptions(req))
  res.json({ token })
})

auth.use((req, _res, next) => {
  if (req.method === 'POST') {
    const cookie: unknown = req.cookies?.[CSRF_COOKIE]
    const header = req.get('x-csrf-token')
    if (typeof cookie !== 'string' || !header || !safeEqual(cookie, header) || !validCsrf(cookie)) {
      fail(403, 'Missing or wrong CSRF token')
    }
  }
  next()
})

function newPassword(value: unknown): string {
  const password = str(value, 'password')
  if (length(password) < 8 || length(password) > 200) fail(400, 'The password needs 8 to 200 characters')
  return password
}

const publicUser = (user: { id: string; email: string }) => ({ id: user.id, email: user.email })

const tooMany = () => fail(429, 'Too many attempts, try again later')

auth.post('/signup', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(str(input['email'], 'email'))
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'That is not an email address')
  const password = newPassword(input['password'])
  const displayName = str(input['displayName'], 'displayName').trim()
  if (length(displayName) < 2 || length(displayName) > 30) fail(400, 'displayName needs 2 to 30 characters')
  const country = COUNTRIES.find((c) => c === input['country']) ?? fail(400, 'country must be DE, AT or CH')

  const passwordHash = await hashPassword(password)
  const user = { id: randomUUID(), email, passwordHash, displayName, country, createdAt: Date.now() }
  await locked(async () => {
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (taken) fail(409, 'That email is already registered')
    await db.insert(users).values(user)
    await startSession(req, res, user.id)
  })
  res.status(201).json({ user: publicUser(user) })
})

// Compared against when there is no such account, so both cases take equally long.
const dummyHash = await hashPassword(randomToken())

auth.post('/login', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(str(input['email'], 'email'))
  const password = str(input['password'], 'password')
  if (password.length > 1000) fail(401, 'Wrong email or password')
  const perClient = `login:${req.ip}:${email}`
  if (!allow(perClient, 10, 15 * MINUTE) || !allow(`login:${email}`, 100, 15 * MINUTE)) tooMany()

  const [user] = await db.select().from(users).where(eq(users.email, email))
  const right = await checkPassword(password, user?.passwordHash ?? dummyHash)
  if (!user || !right) return fail(401, 'Wrong email or password')
  forget(perClient)

  const result = await locked(async () => {
    // The password may have been reset while we were checking it.
    const [fresh] = await db.select().from(users).where(eq(users.id, user.id))
    if (!fresh || fresh.passwordHash !== user.passwordHash) return fail(401, 'Wrong email or password')
    if (!fresh.totpSecret) {
      await startSession(req, res, fresh.id)
      return { user: publicUser(fresh) }
    }
    const previous = await currentSession(req)
    if (previous) await endSession(previous.session.id)
    res.clearCookie(SESSION_COOKIE, cookieOptions(req))
    const token = randomToken()
    await db.insert(pendingLogins).values({
      tokenHash: hmac('pending', token), userId: fresh.id, expiresAt: Date.now() + PENDING_MS,
    })
    res.cookie(PENDING_COOKIE, token, { ...cookieOptions(req), maxAge: PENDING_MS })
    return { requiresTotp: true }
  })
  res.json(result)
})

/** Finishes a two-factor login if `check` accepts the code. */
async function secondFactor(
  req: Request,
  res: Response,
  check: (user: typeof users.$inferSelect, code: string) => Promise<boolean>,
) {
  const code = str(body(req)['code'], 'code')
  const token: unknown = req.cookies?.[PENDING_COOKIE]
  if (typeof token !== 'string') return fail(401, 'Log in with your password first')
  const tokenHash = hmac('pending', token)
  const user = await locked(async () => {
    const [row] = await db.select({ user: users }).from(pendingLogins)
      .innerJoin(users, eq(users.id, pendingLogins.userId))
      .where(and(eq(pendingLogins.tokenHash, tokenHash), gt(pendingLogins.expiresAt, Date.now())))
    if (!row) return fail(401, 'Log in with your password first')
    // Counted per account, so logging in again does not give new guesses.
    const bucket = `totp:${row.user.id}`
    if (!allow(bucket, 5, 15 * MINUTE)) tooMany()
    if (!(await check(row.user, code))) fail(401, 'Wrong code')
    forget(bucket)
    await db.delete(pendingLogins).where(eq(pendingLogins.tokenHash, tokenHash))
    await startSession(req, res, row.user.id)
    return row.user
  })
  res.clearCookie(PENDING_COOKIE, cookieOptions(req))
  res.json({ user: publicUser(user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const step = user.totpSecret ? matchStep(decrypt(user.totpSecret), code.replace(/\s/g, '')) : null
    if (step === null || step <= user.totpLastStep) return false
    await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
    return true
  }))

const hashBackupCode = (userId: string, code: string) =>
  hmac('backup', `${userId}:${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`)

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const used = await db.delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, hashBackupCode(user.id, code))))
      .returning()
    return used.length > 0
  }))

auth.post('/totp/setup', async (req, res) => {
  const { user } = await requireSession(req)
  // Otherwise a stolen session could swap the second factor and lock the owner out.
  if (user.totpSecret) fail(409, 'Two-factor is already on')
  const secret = newSecret()
  const setupToken = randomToken()
  await locked(async () => {
    await db.delete(totpSetups).where(eq(totpSetups.userId, user.id))
    await db.insert(totpSetups).values({
      tokenHash: hmac('setup', setupToken), userId: user.id, secret: encrypt(secret),
      expiresAt: Date.now() + SETUP_MS,
    })
  })
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  const { user } = await requireSession(req)
  const input = body(req)
  const setupToken = str(input['setupToken'], 'setupToken')
  const code = str(input['code'], 'code').replace(/\s/g, '')
  if (!allow(`enable:${user.id}`, 10, 15 * MINUTE)) tooMany()

  const codes = Array.from({ length: 10 }, () => randomBytes(5).toString('hex'))
  await locked(async () => {
    const [setup] = await db.select().from(totpSetups).where(and(
      eq(totpSetups.tokenHash, hmac('setup', setupToken)),
      eq(totpSetups.userId, user.id),
      gt(totpSetups.expiresAt, Date.now()),
    ))
    if (!setup || matchStep(decrypt(setup.secret), code) === null) return fail(400, 'Wrong or expired code')
    await db.batch([
      db.update(users).set({ totpSecret: setup.secret, totpLastStep: 0 }).where(eq(users.id, user.id)),
      db.delete(totpSetups).where(eq(totpSetups.userId, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: hashBackupCode(user.id, c) }))),
    ])
  })
  res.json({ backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  const current = await currentSession(req)
  if (current) await endSession(current.session.id)
  const pending: unknown = req.cookies?.[PENDING_COOKIE]
  if (typeof pending === 'string') {
    await db.delete(pendingLogins).where(eq(pendingLogins.tokenHash, hmac('pending', pending)))
  }
  res.clearCookie(SESSION_COOKIE, cookieOptions(req))
  res.clearCookie(PENDING_COOKIE, cookieOptions(req))
  res.json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireSession(req)
  const rows = await db.select().from(sessions)
    .where(and(eq(sessions.userId, user.id), gt(sessions.expiresAt, Date.now())))
    .orderBy(asc(sessions.createdAt))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const current = await requireSession(req)
  const id = str(body(req)['sessionId'], 'sessionId')
  const [row] = await db.select().from(sessions)
    .where(and(eq(sessions.id, id), eq(sessions.userId, current.user.id)))
  if (!row) fail(404, 'No such session')
  await endSession(id)
  if (id === current.session.id) res.clearCookie(SESSION_COOKIE, cookieOptions(req))
  res.json({})
})

// APP_URL is where the reset link leads. Never built from the Host header.
const resetUrl = new URL(process.env['APP_URL'] ?? 'kram://reset-password')

auth.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(str(body(req)['email'], 'email'))
  const [user] = await db.select().from(users).where(eq(users.email, email))
  // Same answer whether or not there is an account, or the limit is reached.
  if (user && allow(`reset:${email}`, 5, 60 * MINUTE)) {
    const token = randomToken()
    await db.insert(passwordResets).values({
      tokenHash: hmac('reset', token), userId: user.id, expiresAt: Date.now() + RESET_MS,
    })
    const link = new URL(resetUrl)
    link.searchParams.set('token', token)
    sendMail({
      to: user.email,
      subject: 'Reset your Kram password',
      text: `Set a new password within one hour:\n${link.href}\n\nIf you did not ask for this, ignore this email.`,
    })
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const input = body(req)
  const tokenHash = hmac('reset', str(input['token'], 'token'))
  const password = newPassword(input['password'])
  const passwordHash = await hashPassword(password)
  await locked(async () => {
    const [reset] = await db.select().from(passwordResets)
      .where(and(eq(passwordResets.tokenHash, tokenHash), gt(passwordResets.expiresAt, Date.now())))
    if (!reset) return fail(400, 'This link is invalid or expired')
    const { userId } = reset
    // Whoever had access before is signed out everywhere. Two-factor stays on.
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
      db.delete(passwordResets).where(eq(passwordResets.userId, userId)),
      db.delete(sessions).where(eq(sessions.userId, userId)),
      db.delete(pendingLogins).where(eq(pendingLogins.userId, userId)),
      db.delete(totpSetups).where(eq(totpSetups.userId, userId)),
    ])
    closeStreams((stream) => stream.userId === userId)
  })
  res.json({})
})
