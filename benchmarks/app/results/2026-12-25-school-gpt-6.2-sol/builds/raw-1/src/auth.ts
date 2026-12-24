import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import { Router, type Response } from 'express'
import { authenticator } from 'otplib'
import { db, writeDb, writeTransaction } from './db'
import { classes, sessions, tokens, users } from './db/schema'
import { clearSession, cookieOptions, currentUser, emailAddress, fail, inputString, sessionOf } from './http'
import { sendMail } from './mailer'

const deriveKey = promisify(scrypt)
const randomToken = () => randomBytes(32).toString('hex')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const account = ({ id, email }: typeof users.$inferSelect) => ({ id, email })
const validTotp = (code: unknown, secret: string) =>
  typeof code === 'string' && /^\d{6}$/.test(code) && authenticator.check(code, secret)

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  const key = await deriveKey(password, salt, 64) as Buffer
  return `${salt}:${key.toString('hex')}`
}

async function matchesPassword(password: string, hash: string) {
  const [salt, stored] = hash.split(':')
  const key = await deriveKey(password, salt, 64) as Buffer
  return timingSafeEqual(key, Buffer.from(stored, 'hex'))
}

async function signIn(res: Response, userId: string) {
  const id = randomToken()
  await writeDb(() => db.insert(sessions).values({ id, userId, createdAt: new Date().toISOString() }))
  res.cookie('session', id, cookieOptions)
}

function tokenQuery(value: string, purpose: typeof tokens.$inferSelect.purpose) {
  return and(eq(tokens.id, digest(value)), eq(tokens.purpose, purpose), gt(tokens.expiresAt, Date.now()))
}

async function issueToken(userId: string, purpose: typeof tokens.$inferSelect.purpose, minutes: number, secret?: string) {
  const value = randomToken()
  await writeDb(() => db.insert(tokens).values({
    id: digest(value), userId, purpose, secret, expiresAt: Date.now() + minutes * 60_000,
  }))
  return value
}

export const auth = Router()

auth.get('/csrf-token', (_req, res) => {
  const token = randomToken()
  res.cookie('csrf', token, cookieOptions).json({ token })
})

auth.use((req, _res, next) => {
  if (req.method === 'POST' && (!req.signedCookies.csrf || req.get('x-csrf-token') !== req.signedCookies.csrf)) {
    fail(403, 'Invalid CSRF token')
  }
  next()
})

auth.post('/signup', async (req, res) => {
  const { email, password, name, code } = req.body ?? {}
  const address = emailAddress(email)
  const displayName = inputString(name, 60, 'name')
  const credential = inputString(password, 1024, 'password')
  const isTeacher = typeof code === 'string' && code.length > 0 && code === process.env.TEACHER_CODE
  const [schoolClass] = typeof code === 'string' && !isTeacher
    ? await db.select().from(classes).where(eq(classes.code, code))
    : []
  if (!isTeacher && !schoolClass) fail(403, 'Invalid signup code')
  const passwordHash = await hashPassword(credential)
  const [user] = await writeDb(() => db.insert(users).values({
    id: randomUUID(), email: address, passwordHash,
    name: displayName, role: isTeacher ? 'teacher' : 'student', classId: schoolClass?.id ?? null,
  }).onConflictDoNothing({ target: users.email }).returning())
  if (!user) fail(409, 'Email already in use')
  await clearSession(req, res)
  await signIn(res, user.id)
  res.clearCookie('pendingLogin', cookieOptions).status(201).json({ user: account(user) })
})

auth.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {}
  await clearSession(req, res)
  const pending = req.signedCookies.pendingLogin
  if (typeof pending === 'string') await writeDb(() => db.delete(tokens).where(tokenQuery(pending, 'login')))
  res.clearCookie('pendingLogin', cookieOptions)
  if (typeof email !== 'string' || typeof password !== 'string' || password.length > 2048) {
    fail(401, 'Invalid credentials')
  }
  const [user] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase()))
  if (!user || !await matchesPassword(password, user.passwordHash)) fail(401, 'Invalid credentials')
  const credential = randomToken()
  const requiresTotp = await writeTransaction(async tx => {
    const [current] = await tx.select().from(users)
      .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)))
    if (!current) fail(401, 'Invalid credentials')
    if (current.totpSecret) {
      await tx.insert(tokens).values({
        id: digest(credential), userId: user.id, purpose: 'login', expiresAt: Date.now() + 300_000,
      })
      return true
    }
    await tx.insert(sessions).values({ id: credential, userId: user.id, createdAt: new Date().toISOString() })
    return false
  })
  if (requiresTotp) {
    res.cookie('pendingLogin', credential, { ...cookieOptions, maxAge: 300_000 }).json({ requiresTotp: true })
    return
  }
  res.cookie('session', credential, cookieOptions).json({ user: account(user) })
})

for (const method of ['verify', 'backup'] as const) {
  auth.post(`/totp/${method}`, async (req, res) => {
    const pending = req.signedCookies.pendingLogin
    const code = req.body?.code
    if (typeof pending !== 'string' || typeof code !== 'string') fail(401, 'Invalid challenge or code')
    const challengeQuery = tokenQuery(pending, 'login')
    const [result] = await db.select({ user: users }).from(tokens)
      .innerJoin(users, eq(tokens.userId, users.id)).where(challengeQuery)
    if (!result) fail(401, 'Invalid challenge or code')
    const { user } = result
    const secret = user.totpSecret
    if (!secret) fail(401, 'Invalid challenge or code')
    if (method === 'verify' && !validTotp(code, secret)) fail(401, 'Invalid challenge or code')
    const sessionId = randomToken()
    await writeTransaction(async tx => {
      const [challenge] = await tx.delete(tokens).where(challengeQuery).returning()
      if (!challenge) fail(401, 'Invalid challenge or code')
      if (method === 'backup') {
        const [backup] = await tx.delete(tokens).where(and(tokenQuery(code, 'backup'), eq(tokens.userId, user.id))).returning()
        if (!backup) fail(401, 'Invalid challenge or code')
      }
      await tx.insert(sessions).values({ id: sessionId, userId: user.id, createdAt: new Date().toISOString() })
    })
    res.cookie('session', sessionId, cookieOptions).clearCookie('pendingLogin', cookieOptions)
      .json({ user: account(user) })
  })
}

auth.post('/totp/setup', async (req, res) => {
  const user = await currentUser(req)
  if (user.totpSecret) fail(400, 'Two-factor authentication is already enabled')
  const secret = authenticator.generateSecret(20)
  const setupToken = await issueToken(user.id, 'setup', 10, secret)
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  const user = await currentUser(req)
  const { setupToken, code } = req.body ?? {}
  if (typeof setupToken !== 'string') fail(400, 'Invalid setup token')
  const query = and(tokenQuery(setupToken, 'setup'), eq(tokens.userId, user.id))
  const [setup] = await db.select().from(tokens).where(query)
  if (!setup?.secret || !validTotp(code, setup.secret)) fail(400, 'Invalid setup token or code')
  const backupCodes = Array.from({ length: 10 }, () => randomBytes(12).toString('hex'))
  await writeTransaction(async tx => {
    const [updated] = await tx.update(users).set({ totpSecret: setup.secret })
      .where(and(eq(users.id, user.id), isNull(users.totpSecret))).returning()
    if (!updated) fail(400, 'Two-factor authentication is already enabled')
    await tx.delete(tokens).where(and(eq(tokens.userId, user.id), eq(tokens.purpose, 'setup')))
    await tx.insert(tokens).values(backupCodes.map(code => ({
      id: digest(code), userId: user.id, purpose: 'backup' as const, expiresAt: Number.MAX_SAFE_INTEGER,
    })))
  })
  res.json({ backupCodes })
})

auth.post('/logout', async (req, res) => {
  await clearSession(req, res)
  const pending = req.signedCookies.pendingLogin
  if (typeof pending === 'string') await writeDb(() => db.delete(tokens).where(tokenQuery(pending, 'login')))
  res.clearCookie('pendingLogin', cookieOptions).json({})
})

auth.get('/session', async (req, res) => {
  res.json({ user: account(await currentUser(req)) })
})

auth.get('/sessions', async (req, res) => {
  const user = await currentUser(req)
  const result = await db.select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions).where(eq(sessions.userId, user.id)).orderBy(desc(sessions.createdAt))
  res.json({ sessions: result })
})

auth.post('/sessions/revoke', async (req, res) => {
  const user = await currentUser(req)
  const id = inputString(req.body?.sessionId, 64, 'sessionId')
  const [removed] = await writeDb(() => db.delete(sessions).where(sessionOf(user.id, id)).returning())
  if (!removed) fail(401, 'Session not found')
  if (id === req.signedCookies.session) res.clearCookie('session', cookieOptions)
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  const email = emailAddress(req.body?.email)
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (user) {
    const token = await issueToken(user.id, 'reset', 30)
    const link = new URL('/reset-password', process.env.APP_ORIGIN ?? `http://localhost:${process.env.PORT ?? 3000}`)
    link.searchParams.set('token', token)
    sendMail({ to: email, subject: 'Reset your password', text: `Reset your password: ${link.href}` })
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const token = inputString(req.body?.token, 64, 'token')
  const password = inputString(req.body?.password, 1024, 'password')
  const query = tokenQuery(token, 'reset')
  const passwordHash = await hashPassword(password)
  await writeTransaction(async tx => {
    const [reset] = await tx.delete(tokens).where(query).returning()
    if (!reset) fail(400, 'Invalid reset token')
    await tx.update(users).set({ passwordHash }).where(eq(users.id, reset.userId))
    await tx.delete(sessions).where(eq(sessions.userId, reset.userId))
    await tx.delete(tokens).where(and(eq(tokens.userId, reset.userId), eq(tokens.purpose, 'reset')))
    await tx.delete(tokens).where(and(eq(tokens.userId, reset.userId), eq(tokens.purpose, 'login')))
  })
  res.json({})
})
