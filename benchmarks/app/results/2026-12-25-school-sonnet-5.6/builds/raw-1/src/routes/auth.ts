import { randomInt } from 'node:crypto'
import { and, asc, eq, gt } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from '../config'
import { decrypt, encrypt, hashPassword, hmac, randomToken, safeEqual, sha256, verifyPassword } from '../crypto'
import { db } from '../db/index'
import { backupCodes, classes, loginChallenges, passwordResets, sessions, users } from '../db/schema'
import { closeStreams } from '../events'
import { body, fail, locked, nonBlank, rateLimit, text } from '../http'
import { sendMail } from '../mailer'
import { cookieOptions, endSession, requireSession, signIn, signOut } from '../session'
import { matchStep, newSecret } from '../totp'

export const auth = Router()

const CSRF_COOKIE = 'csrf'
const CHALLENGE_COOKIE = 'login_challenge'
const CHALLENGE_MS = 5 * 60 * 1000
const SETUP_MS = 10 * 60 * 1000
const RESET_MS = 60 * 60 * 1000
const WINDOW_MS = 15 * 60 * 1000

const signupFailures = rateLimit(100, WINDOW_MS)
const loginFailures = rateLimit(10, WINDOW_MS)
const secondFactorFailures = rateLimit(10, WINDOW_MS)
const resetMails = rateLimit(5, WINDOW_MS)
const TOO_MANY = 'Too many attempts, try again later'

// Signed double-submit token: the header must equal the cookie, and the server must have issued it.
const csrfToken = () => {
  const nonce = randomToken(18)
  return `${nonce}.${hmac('csrf', nonce)}`
}

auth.get('/csrf-token', (req, res) => {
  const token = csrfToken()
  res.cookie(CSRF_COOKIE, token, cookieOptions(req)).json({ token })
})

auth.use((req, _res, next) => {
  if (req.method !== 'POST') return next()
  const header = req.get('x-csrf-token') ?? ''
  const [nonce = '', signature = ''] = header.split('.')
  if (header !== req.cookies[CSRF_COOKIE] || !safeEqual(signature, hmac('csrf', nonce))) fail(403, 'Invalid CSRF token')
  next()
})

const publicUser = (user: { id: number, email: string }) => ({ id: user.id, email: user.email })
const normalizeEmail = (value: unknown) => text(value, 'email', 254).trim().toLowerCase()
const newPassword = (value: unknown) => text(value, 'password', 200, 8)

auth.post('/signup', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email'])
  if (!/^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(email)) fail(400, 'email is not valid')
  const password = newPassword(input['password'])
  const name = nonBlank(input['name'], 'name', 60)
  const code = typeof input['code'] === 'string' ? input['code'] : ''

  // The code is checked first: without a valid one nobody learns which addresses have accounts.
  const ip = req.ip ?? ''
  if (!signupFailures.take(ip)) fail(429, TOO_MANY)
  const isTeacher = safeEqual(code, config.teacherCode)
  const [klass] = isTeacher ? [] : await db.select().from(classes).where(eq(classes.code, code))
  if (!isTeacher && !klass) fail(403, 'Invalid code')
  signupFailures.refund(ip)

  const passwordHash = await hashPassword(password)
  await locked(async () => {
    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (existing) fail(409, 'Email is already in use')
    const [user] = await db.insert(users).values({
      email, passwordHash, name, role: isTeacher ? 'teacher' : 'student', classId: klass?.id ?? null,
    }).returning()
    await signIn(req, res, user!.id)
    res.status(201).json({ user: publicUser(user!) })
  })
})

// Compared against for unknown addresses, so that the response time does not reveal which addresses exist.
const dummyHash = await hashPassword(randomToken())

auth.post('/login', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email'])
  const password = text(input['password'], 'password', 200)
  const key = `${req.ip} ${email}`
  if (!loginFailures.take(key)) fail(429, TOO_MANY)

  const [found] = await db.select().from(users).where(eq(users.email, email))
  const correct = await verifyPassword(password, found?.passwordHash ?? dummyHash)
  await locked(async () => {
    // Read again: the password may have been reset while it was being checked.
    const [user] = found ? await db.select().from(users).where(eq(users.id, found.id)) : []
    if (!correct || !user || user.passwordHash !== found!.passwordHash) return fail(401, 'Wrong email or password')
    loginFailures.clear(key)
    if (!user.totpSecret) {
      await signIn(req, res, user.id)
      res.json({ user: publicUser(user) })
      return
    }
    await signOut(req, res)
    const token = randomToken()
    await db.insert(loginChallenges)
      .values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + CHALLENGE_MS })
    res.cookie(CHALLENGE_COOKIE, token, { ...cookieOptions(req), maxAge: CHALLENGE_MS }).json({ requiresTotp: true })
  })
})

type User = typeof users.$inferSelect

async function secondFactor(req: Request, res: Response, check: (user: User, code: string) => Promise<boolean>) {
  const code = text(body(req)['code'], 'code', 64)
  const token: unknown = req.cookies[CHALLENGE_COOKIE]
  await locked(async () => {
    const tokenHash = sha256(typeof token === 'string' ? token : '')
    const [row] = await db.select().from(loginChallenges).innerJoin(users, eq(users.id, loginChallenges.userId))
      .where(and(eq(loginChallenges.tokenHash, tokenHash), gt(loginChallenges.expiresAt, Date.now())))
    if (!row) return fail(401, 'Log in with email and password first')
    const user = row.users
    const key = String(user.id)
    if (!secondFactorFailures.take(key)) fail(429, TOO_MANY)
    if (!await check(user, code)) fail(401, 'Wrong code')
    secondFactorFailures.clear(key)
    await db.delete(loginChallenges).where(eq(loginChallenges.tokenHash, tokenHash))
    res.clearCookie(CHALLENGE_COOKIE, cookieOptions(req))
    await signIn(req, res, user.id)
    res.json({ user: publicUser(user) })
  })
}

auth.post('/totp/verify', (req, res) => secondFactor(req, res, async (user, code) => {
  const step = user.totpSecret ? matchStep(decrypt(user.totpSecret), code, user.totpLastStep) : null
  if (step === null) return false
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
  return true
}))

const backupHash = (code: string) => hmac('backup', code.toLowerCase().replace(/[\s-]/g, ''))

auth.post('/totp/backup', (req, res) => secondFactor(req, res, async (user, code) => {
  const used = await db.delete(backupCodes)
    .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, backupHash(code)))).returning()
  return used.length > 0
}))

auth.post('/totp/setup', async (req, res) => {
  await requireSession(req)
  await locked(async () => {
    const { user } = await requireSession(req)
    // Otherwise whoever holds a session could replace the owner's second factor.
    if (user.totpSecret) fail(409, 'Two-factor is already on')
    const secret = newSecret()
    const setupToken = randomToken()
    await db.update(users).set({
      totpSetupHash: sha256(setupToken), totpSetupSecret: encrypt(secret), totpSetupExpires: Date.now() + SETUP_MS,
    }).where(eq(users.id, user.id))
    res.json({ secret, setupToken })
  })
})

const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
const newBackupCode = () => Array.from({ length: 10 }, () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)]).join('')

auth.post('/totp/enable', async (req, res) => {
  await requireSession(req)
  await locked(async () => {
    const { user } = await requireSession(req)
    const input = body(req)
    const setupToken = text(input['setupToken'], 'setupToken', 200)
    const code = text(input['code'], 'code', 64)
    if (user.totpSecret || !user.totpSetupSecret || user.totpSetupHash !== sha256(setupToken)
      || user.totpSetupExpires! <= Date.now()) fail(400, 'Setup is not valid, start again')
    const key = String(user.id)
    if (!secondFactorFailures.take(key)) fail(429, TOO_MANY)
    const step = matchStep(decrypt(user.totpSetupSecret!), code, 0)
    if (step === null) fail(400, 'Wrong code')
    secondFactorFailures.clear(key)
    const codes = Array.from({ length: 10 }, newBackupCode)
    await db.batch([
      db.update(users).set({
        totpSecret: user.totpSetupSecret, totpLastStep: step!,
        totpSetupHash: null, totpSetupSecret: null, totpSetupExpires: null,
      }).where(eq(users.id, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map(c => ({ userId: user.id, codeHash: backupHash(c) }))),
    ])
    res.json({ backupCodes: codes })
  })
})

auth.post('/logout', async (req, res) => {
  await locked(async () => {
    await signOut(req, res)
    const token: unknown = req.cookies[CHALLENGE_COOKIE]
    if (typeof token === 'string') await db.delete(loginChallenges).where(eq(loginChallenges.tokenHash, sha256(token)))
    res.clearCookie(CHALLENGE_COOKIE, cookieOptions(req)).json({})
  })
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
  res.json({ sessions: rows.map(s => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  await locked(async () => {
    const { user } = await requireSession(req)
    const sessionId = text(body(req)['sessionId'], 'sessionId', 100)
    if (!await endSession(user.id, sessionId)) fail(404, 'No such session')
    res.json({})
  })
})

auth.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(body(req)['email'])
  await locked(async () => {
    const [user] = await db.select().from(users).where(eq(users.email, email))
    // The answer is the same whether or not the account exists.
    if (!user || !resetMails.take(email)) return
    const token = randomToken()
    await db.insert(passwordResets)
      .values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + RESET_MS })
    sendMail({
      to: user.email,
      subject: 'Reset your Klassenraum password',
      text: `Set a new password within one hour:\n${config.appUrl}/reset-password?token=${token}\n`,
    })
  })
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const input = body(req)
  const tokenHash = sha256(text(input['token'], 'token', 200))
  const password = newPassword(input['password'])
  const valid = () => db.select().from(passwordResets)
    .where(and(eq(passwordResets.tokenHash, tokenHash), gt(passwordResets.expiresAt, Date.now())))
  // Checked before hashing, so that made-up tokens stay cheap.
  if (!(await valid()).length) fail(400, 'Token is not valid')
  const passwordHash = await hashPassword(password)
  await locked(async () => {
    const [reset] = await valid()
    if (!reset) return fail(400, 'Token is not valid')
    const { userId } = reset
    const [user] = await db.select().from(users).where(eq(users.id, userId))
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
      db.delete(passwordResets).where(eq(passwordResets.userId, userId)),
      db.delete(sessions).where(eq(sessions.userId, userId)),
      db.delete(loginChallenges).where(eq(loginChallenges.userId, userId)),
    ])
    closeStreams(userId)
    loginFailures.clear(`${req.ip} ${user!.email}`)
    res.json({})
  })
})
