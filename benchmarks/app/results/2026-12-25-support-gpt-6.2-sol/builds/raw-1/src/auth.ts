import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { and, eq, gt, inArray, lte } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { generateSecret, verify } from 'otplib'
import { db } from './db'
import { authTokens, sessions, users } from './db/schema'
import { emailAddress, fail, HttpError, ok, route } from './http'
import { sendMail } from './mailer'

export const authSecret = process.env.AUTH_SECRET
if (!authSecret) throw new Error('AUTH_SECRET is required')

const minute = 60_000
const sessionLifetime = 30 * 24 * 60 * minute
const cookieOptions = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' as const }
const randomToken = () => randomBytes(32).toString('base64url')
const hashToken = (value: string) => createHmac('sha256', authSecret).update(value).digest('hex')
const scryptAsync = promisify(scrypt)
const encryptionKey = createHmac('sha256', authSecret).update('totp encryption key').digest()

function encrypt(secret: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
  return Buffer.concat([iv, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

function decrypt(secret: string) {
  const bytes = Buffer.from(secret, 'base64url')
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey, bytes.subarray(0, 12))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8')
}

const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024

async function hashPassword(password: string, salt = randomBytes(16).toString('hex')) {
  const key = await scryptAsync(password, salt, 64) as Buffer
  return `${salt}:${key.toString('hex')}`
}

const credentialsError = () => fail(401, 'Invalid credentials')
type User = typeof users.$inferSelect
const publicUser = ({ id, email }: User) => ({ id, email })

export async function requireSession(req: Request) {
  const token = req.cookies.session
  if (typeof token !== 'string') return fail(401, 'Authentication required')
  const [result] = await db.select({ user: users, session: sessions }).from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, Date.now())))
  return result ?? fail(401, 'Authentication required')
}

export const sessionStreams = new Map<string, Set<Response>>()

function closeStreams(id: string) {
  for (const stream of sessionStreams.get(id) ?? []) stream.end()
  sessionStreams.delete(id)
}

async function clearSession(req: Request, res: Response) {
  const token = req.cookies.session
  if (typeof token === 'string') {
    const removed = await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token))).returning({ id: sessions.id })
    for (const { id } of removed) closeStreams(id)
  }
  res.clearCookie('session', cookieOptions)
}

async function clearChallenge(req: Request, res: Response) {
  const token = req.cookies.loginChallenge
  if (typeof token === 'string') {
    await db.delete(authTokens).where(and(eq(authTokens.hash, hashToken(token)), eq(authTokens.kind, 'login')))
  }
  res.clearCookie('loginChallenge', cookieOptions)
}

function sessionValues(userId: string, token: string) {
  const createdAt = Date.now()
  return { id: randomUUID(), userId, tokenHash: hashToken(token), createdAt, expiresAt: createdAt + sessionLifetime }
}

function setSession(res: Response, token: string) {
  res.cookie('session', token, { ...cookieOptions, maxAge: sessionLifetime })
}

type TokenKind = typeof authTokens.$inferSelect.kind
async function findToken(kind: TokenKind, token: unknown) {
  if (typeof token !== 'string' || token.length > 128) return undefined
  const [row] = await db.select().from(authTokens).where(and(
    eq(authTokens.kind, kind), eq(authTokens.hash, hashToken(token)), gt(authTokens.expiresAt, Date.now()),
  ))
  return row
}

async function issueToken(kind: TokenKind, userId: string, lifetime: number, data?: string) {
  const token = randomToken()
  await db.delete(authTokens).where(and(eq(authTokens.kind, kind), lte(authTokens.expiresAt, Date.now())))
  await db.insert(authTokens).values({ hash: hashToken(token), kind, userId, expiresAt: Date.now() + lifetime, data })
  return token
}

async function totpStep(secret: string, code: unknown, afterTimeStep?: number) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return undefined
  const result = await verify({ secret: decrypt(secret), token: code, epochTolerance: 30, afterTimeStep })
  return result.valid && 'timeStep' in result ? result.timeStep : undefined
}

export const auth = Router()
auth.get('/csrf-token', (_req, res) => {
  const token = randomToken()
  res.set('Cache-Control', 'no-store').cookie('csrf', token, { ...cookieOptions, signed: true }).json({ token })
})

auth.use((req, res, next) => {
  res.set('Cache-Control', 'no-store')
  if (req.method === 'POST' && (!req.signedCookies.csrf || req.get('x-csrf-token') !== req.signedCookies.csrf)) {
    return next(new HttpError(403, 'Invalid CSRF token'))
  }
  next()
})

const limit = rateLimit({
  windowMs: 15 * minute,
  limit: 100,
  skipSuccessfulRequests: true,
  message: { error: 'Too many attempts' },
})
const resetLimit = rateLimit({
  windowMs: 15 * minute,
  limit: 20,
  message: { error: 'Too many attempts' },
})

auth.post('/signup', resetLimit, route(async (req, res) => {
  const { name, acceptTerms, password } = req.body ?? {}
  const email = emailAddress(req.body?.email)
  if (!email || !validPassword(password) || typeof name !== 'string' || !name.trim() ||
      [...name].length > 60 || acceptTerms !== true) fail(400, 'Invalid signup input')
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
  if (existing) fail(409, 'Email already taken')
  const user = { id: randomUUID(), email, name, password: await hashPassword(password) }
  const token = randomToken()
  await clearSession(req, res)
  await clearChallenge(req, res)
  await db.transaction(async tx => {
    await tx.insert(users).values(user)
    await tx.insert(sessions).values(sessionValues(user.id, token))
    sendMail({ to: email, subject: 'Welcome', text: `Welcome, ${name}!` })
  })
  setSession(res, token)
  res.status(201).json({ user: { id: user.id, email } })
}))

auth.post('/login', limit, route(async (req, res) => {
  const email = emailAddress(req.body?.email)
  const password = req.body?.password
  if (!email || !validPassword(password)) return credentialsError()
  const [user] = await db.select().from(users).where(eq(users.email, email))
  const stored = user?.password ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`
  const computed = await hashPassword(password, stored.split(':')[0])
  if (!timingSafeEqual(Buffer.from(stored), Buffer.from(computed)) || !user) return credentialsError()
  await clearSession(req, res)
  await clearChallenge(req, res)
  if (user.totpSecret) {
    const challenge = await issueToken('login', user.id, 5 * minute)
    res.cookie('loginChallenge', challenge, { ...cookieOptions, maxAge: 5 * minute })
    return res.json({ requiresTotp: true })
  }
  const token = randomToken()
  await db.insert(sessions).values(sessionValues(user.id, token))
  setSession(res, token)
  return res.json({ user: publicUser(user) })
}))

for (const method of ['verify', 'backup'] as const) {
  auth.post(`/totp/${method}`, limit, route(async (req, res) => {
    const challenge = await findToken('login', req.cookies.loginChallenge)
    if (!challenge) return credentialsError()
    const [user] = await db.select().from(users).where(eq(users.id, challenge.userId))
    if (!user?.totpSecret) return credentialsError()
    const step = method === 'verify' ? await totpStep(user.totpSecret, req.body?.code, user.totpStep ?? undefined) : undefined
    const backup = method === 'backup' ? await findToken('backup', req.body?.code) : undefined
    if (step === undefined && backup?.userId !== user.id) return credentialsError()
    const token = randomToken()
    await db.transaction(async tx => {
      if (step !== undefined) await tx.update(users).set({ totpStep: step }).where(eq(users.id, user.id))
      if (backup) await tx.delete(authTokens).where(eq(authTokens.hash, backup.hash))
      await tx.delete(authTokens).where(eq(authTokens.hash, challenge.hash))
      await tx.insert(sessions).values(sessionValues(user.id, token))
    })
    res.clearCookie('loginChallenge', cookieOptions)
    setSession(res, token)
    return res.json({ user: publicUser(user) })
  }))
}

auth.post('/totp/setup', route(async (req, res) => {
  const { user, session } = await requireSession(req)
  if (user.totpSecret) fail(400, 'Two-factor authentication is already enabled')
  const secret = generateSecret()
  const setupToken = await issueToken('setup', user.id, 10 * minute, `${session.id}:${encrypt(secret)}`)
  res.json({ secret, setupToken })
}))

auth.post('/totp/enable', limit, route(async (req, res) => {
  const { user, session } = await requireSession(req)
  const setup = await findToken('setup', req.body?.setupToken)
  const [setupSession, secret] = setup?.data?.split(':') ?? []
  if (user.totpSecret || setup?.userId !== user.id || setupSession !== session.id || !secret) {
    fail(400, 'Invalid setup token')
  }
  if (await totpStep(secret, req.body?.code) === undefined) fail(400, 'Invalid code')
  const backupCodes = Array.from({ length: 10 }, () => randomBytes(12).toString('hex'))
  await db.transaction(async tx => {
    await tx.update(users).set({ totpSecret: secret }).where(eq(users.id, user.id))
    await tx.delete(authTokens).where(and(eq(authTokens.userId, user.id), eq(authTokens.kind, 'setup')))
    await tx.insert(authTokens).values(backupCodes.map(code => ({
      hash: hashToken(code), userId: user.id, kind: 'backup' as const, expiresAt: Number.MAX_SAFE_INTEGER,
    })))
  })
  res.json({ backupCodes })
}))

auth.post('/logout', route(async (req, res) => {
  await clearSession(req, res)
  await clearChallenge(req, res)
  return ok(res)
}))

auth.get('/session', route(async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
}))

auth.get('/sessions', route(async (req, res) => {
  const { user } = await requireSession(req)
  const active = await db.select({ id: sessions.id, createdAt: sessions.createdAt }).from(sessions)
    .where(and(eq(sessions.userId, user.id), gt(sessions.expiresAt, Date.now())))
  res.json({ sessions: active.map(session => ({ ...session, createdAt: new Date(session.createdAt).toISOString() })) })
}))

auth.post('/sessions/revoke', route(async (req, res) => {
  const { user, session } = await requireSession(req)
  const { sessionId } = req.body ?? {}
  if (typeof sessionId !== 'string') fail(401, 'Session not found')
  const [removed] = await db.delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id))).returning({ id: sessions.id })
  if (!removed) fail(401, 'Session not found')
  closeStreams(sessionId)
  if (sessionId === session.id) res.clearCookie('session', cookieOptions)
  return ok(res)
}))

auth.post('/password-reset/request', resetLimit, route(async (req, res) => {
  const email = emailAddress(req.body?.email)
  if (email) {
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (user) {
      const token = await issueToken('reset', user.id, 30 * minute)
      sendMail({ to: email, subject: 'Reset password', text: `Reset your password: /reset-password?token=${token}` })
    }
  }
  return ok(res)
}))

auth.post('/password-reset/confirm', limit, route(async (req, res) => {
  const reset = await findToken('reset', req.body?.token)
  const password = req.body?.password
  if (!reset || !validPassword(password)) fail(400, 'Invalid token or password')
  const updatedPassword = await hashPassword(password)
  const removed = await db.transaction(async tx => {
    await tx.update(users).set({ password: updatedPassword }).where(eq(users.id, reset.userId))
    await tx.delete(authTokens).where(and(eq(authTokens.userId, reset.userId), inArray(authTokens.kind, ['reset', 'login', 'setup'])))
    return tx.delete(sessions).where(eq(sessions.userId, reset.userId)).returning({ id: sessions.id })
  })
  for (const { id } of removed) closeStreams(id)
  return ok(res)
}))
