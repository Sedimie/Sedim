import { randomBytes, randomUUID } from 'node:crypto'
import { and, desc, eq, gt } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { closeStreams } from '../chat/events'
import { db, exclusive } from '../db/index'
import { backupCodes, resetTokens, sessions, users } from '../db/schema'
import { env } from '../env'
import { body, HttpError, length, normalizeEmail } from '../http'
import { sendMail } from '../mailer'
import { hashPassword, hashToken, randomToken, safeEqual, seal, unseal, verifyPassword } from './crypto'
import { allow, attempt, clear, refund } from './ratelimit'
import { clearSessionCookie, cookieOptions, endSession, findSession, requireSession, startSession, type User } from './sessions'
import { matchStep, newSecret } from './totp'

export const auth = Router()

// CSRF: a signed cookie that has to match the x-csrf-token header.
const CSRF_COOKIE = 'csrf'

function readCsrfCookie(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const [token = '', signature = ''] = value.split('.')
  return token && safeEqual(signature, hashToken(`csrf:${token}`)) ? token : null
}

auth.get('/csrf-token', (req, res) => {
  const token = readCsrfCookie(req.cookies?.[CSRF_COOKIE]) ?? randomToken()
  res.cookie(CSRF_COOKIE, `${token}.${hashToken(`csrf:${token}`)}`, cookieOptions)
  res.json({ token })
})

auth.use((req, _res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  const expected = readCsrfCookie(req.cookies?.[CSRF_COOKIE])
  if (!expected || !safeEqual(req.get('x-csrf-token') ?? '', expected)) throw new HttpError(403, 'Invalid CSRF token')
  next()
})

const publicUser = (user: User) => ({ id: user.id, email: user.email })

function validPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 1024) {
    throw new HttpError(400, 'Password must have 8 to 1024 characters')
  }
  return value
}

/** A failed email must not fail the request; the account or token already exists. */
function deliver(mail: Parameters<typeof sendMail>[0]): void {
  try {
    sendMail(mail)
  } catch (error) {
    console.error('Sending email failed:', (error as Error).message)
  }
}

auth.post('/signup', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email'])
  if (!email) throw new HttpError(400, 'A valid email is required')
  const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
  if (!name || length(name) > 60) throw new HttpError(400, 'Name must have 1 to 60 characters')
  if (input['acceptTerms'] !== true) throw new HttpError(400, 'You must accept the terms')
  const passwordHash = await hashPassword(validPassword(input['password']))

  const id = randomUUID()
  await exclusive(async () => {
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (taken) throw new HttpError(409, 'Email is already registered')
    const now = Date.now()
    await db.insert(users).values({ id, email, name, passwordHash, termsAcceptedAt: now, createdAt: now })
    deliver({ to: email, subject: 'Welcome', text: `Hi ${name},\n\nwelcome! Your account is ready.` })
    await startSession(req, res, id)
  })
  res.status(201).json({ user: { id, email } })
})

// Compared against when there is no such account, so both cases take as long.
const dummyHash = await hashPassword(randomToken())

auth.post('/login', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email'])
  const password = input['password']
  if (!email || typeof password !== 'string' || password.length > 1024) throw new HttpError(401, 'Wrong email or password')
  const keys = [[`login:${req.ip}:${email}`, 10], [`login-email:${email}`, 100], [`login-ip:${req.ip}`, 1000]] as const
  for (const [key, limit] of keys) attempt(key, limit)

  const [user] = await db.select().from(users).where(eq(users.email, email))
  const correct = await verifyPassword(password, user?.passwordHash ?? dummyHash)
  if (!user || !correct) throw new HttpError(401, 'Wrong email or password')
  for (const [key] of keys) refund(key)

  const pending = await exclusive(async () => {
    // The password may have been reset while we were checking the old one.
    const [current] = await db.select().from(users).where(eq(users.id, user.id))
    if (current?.passwordHash !== user.passwordHash) throw new HttpError(401, 'Wrong email or password')
    const needsTotp = current.totpSecret !== null
    await startSession(req, res, user.id, needsTotp)
    return needsTotp
  })
  res.json(pending ? { requiresTotp: true } : { user: publicUser(user) })
})

/** Completes a login that is waiting for a second factor. `consume` checks and uses up the code. */
function secondFactor(consume: (user: User, code: unknown) => Promise<boolean>) {
  return async (req: Request, res: Response) => {
    const user = await exclusive(async () => {
      const { user } = await requireSession(req, true)
      const key = `2fa:${user.id}`
      attempt(key, 5)
      if (!(await consume(user, body(req)['code']))) throw new HttpError(401, 'Wrong code')
      clear(key)
      await startSession(req, res, user.id)
      return user
    })
    res.json({ user: publicUser(user) })
  }
}

auth.post('/totp/verify', secondFactor(async (user, code) => {
  const secret = user.totpSecret && unseal(user.totpSecret)
  const step = secret ? matchStep(secret, code, user.totpLastStep) : null
  if (step === null) return false
  await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
  return true
}))

const backupHash = (userId: string, code: string) => hashToken(`${userId}:${code.toLowerCase().replace(/[^a-z0-9]/g, '')}`)

auth.post('/totp/backup', secondFactor(async (user, code) => {
  if (typeof code !== 'string') return false
  const used = await db.delete(backupCodes)
    .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, backupHash(user.id, code))))
    .returning()
  return used.length === 1
}))

auth.post('/totp/setup', async (req, res) => {
  const { user } = await requireSession(req)
  if (user.totpSecret) throw new HttpError(400, 'Two-factor is already on')
  const secret = newSecret()
  const setupToken = seal(JSON.stringify({ userId: user.id, secret, expiresAt: Date.now() + 10 * 60_000 }))
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  const codes = await exclusive(async () => {
    const { user } = await requireSession(req)
    if (user.totpSecret) throw new HttpError(400, 'Two-factor is already on')
    const input = body(req)
    const opened = typeof input['setupToken'] === 'string' ? unseal(input['setupToken']) : null
    const setup = opened ? (JSON.parse(opened) as { userId: string; secret: string; expiresAt: number }) : null
    if (!setup || setup.userId !== user.id || setup.expiresAt < Date.now()) throw new HttpError(400, 'Setup expired, start again')
    attempt(`enable:${user.id}`, 10)
    if (matchStep(setup.secret, input['code']) === null) throw new HttpError(400, 'Wrong code')

    const codes = Array.from({ length: 10 }, () => randomBytes(8).toString('hex'))
    await db.batch([
      db.update(users).set({ totpSecret: seal(setup.secret) }).where(eq(users.id, user.id)),
      db.insert(backupCodes).values(codes.map((code) => ({ userId: user.id, codeHash: backupHash(user.id, code) }))),
    ])
    return codes
  })
  res.json({ backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await exclusive(() => endSession(req))
  clearSessionCookie(res)
  res.json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireSession(req)
  const rows = await db.select({ id: sessions.id, createdAt: sessions.createdAt }).from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pendingTotp, false), gt(sessions.expiresAt, Date.now())))
    .orderBy(desc(sessions.createdAt))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  await exclusive(async () => {
    const { user } = await requireSession(req)
    const sessionId = body(req)['sessionId']
    const gone = typeof sessionId === 'string'
      ? await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id))).returning()
      : []
    if (!gone.length) throw new HttpError(404, 'No such session')
    closeStreams((stream) => stream.sessionId === sessionId)
  })
  if (!(await findSession(req))) clearSessionCookie(res)
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(body(req)['email'])
  // The answer is the same whether or not the account exists.
  if (email && allow(`reset:${email}`, 5)) {
    await exclusive(async () => {
      const [user] = await db.select().from(users).where(eq(users.email, email))
      if (!user) return
      const token = randomToken()
      await db.insert(resetTokens).values({ tokenHash: hashToken(token), userId: user.id, expiresAt: Date.now() + 3600_000 })
      deliver({
        to: user.email,
        subject: 'Reset your password',
        text: `Reset your password here (valid for one hour):\n${env.appUrl}/reset-password?token=${token}\n`,
      })
    })
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = body(req)
  const invalid = () => new HttpError(400, 'Invalid or expired token')
  if (typeof token !== 'string') throw invalid()
  const valid = () => and(eq(resetTokens.tokenHash, hashToken(token)), gt(resetTokens.expiresAt, Date.now()))
  if (!(await db.select().from(resetTokens).where(valid())).length) throw invalid()
  const passwordHash = await hashPassword(validPassword(password))

  await exclusive(async () => {
    const [row] = await db.select().from(resetTokens).where(valid())
    if (!row) throw invalid()
    // A reset ends every session and every other reset link.
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, row.userId)),
      db.delete(resetTokens).where(eq(resetTokens.userId, row.userId)),
      db.delete(sessions).where(eq(sessions.userId, row.userId)),
    ])
    closeStreams((stream) => stream.userId === row.userId)
  })
  res.json({})
})
