import { randomBytes, randomUUID } from 'node:crypto'
import { and, desc, eq, gt } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from './config'
import {
  decrypt, encrypt, hashPassword, hmac, newTotpSecret, randomToken, safeEqual, sha256, totpStep, verifyPassword,
} from './crypto'
import { db, exclusive } from './db'
import { backupCodes, passwordResets, sessions, users } from './db/schema'
import { closeStreams } from './events'
import { allow, body, fail, forget, length, limit, normalizeEmail } from './http'
import { sendMail } from './mailer'
import { cookieOptions, endSession, findSession, requireSession, startSession } from './session'

export const auth = Router()

type User = typeof users.$inferSelect
const publicUser = (user: { id: string; email: string }) => ({ id: user.id, email: user.email })

// --- CSRF: a signed token that must be in both a cookie and a header ---

const signCsrf = (nonce: string) => `${nonce}.${hmac('csrf', nonce)}`

auth.get('/csrf-token', (req, res) => {
  const token = signCsrf(randomToken())
  res.cookie('csrf', token, cookieOptions)
  res.json({ token })
})

auth.use((req, _res, next) => {
  if (req.method !== 'POST') return next()
  const cookie: unknown = req.cookies?.['csrf']
  const header = req.get('x-csrf-token')
  const valid = typeof cookie === 'string' && header !== undefined &&
    safeEqual(cookie, header) && safeEqual(header, signCsrf(header.split('.')[0]!))
  if (!valid) fail(403, 'Bad CSRF token')
  next()
})

// --- Signup, login, logout ---

function newPassword(value: unknown): string {
  if (typeof value !== 'string' || length(value) < 8 || length(value) > 200) {
    return fail(400, 'Password must have 8 to 200 characters')
  }
  return value
}

auth.post('/signup', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email']) ?? fail(400, 'A valid email is needed')
  const password = newPassword(input['password'])
  const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
  if (length(name) < 1 || length(name) > 60) fail(400, 'Name must have 1 to 60 characters')
  if (input['acceptTerms'] !== true) fail(400, 'You must accept the terms')
  limit(`signup:${req.ip}`, 100)

  const passwordHash = await hashPassword(password)
  const user = { id: randomUUID(), email, name, passwordHash, acceptedTermsAt: Date.now(), createdAt: Date.now() }
  await exclusive(async () => {
    const created = await db.insert(users).values(user).onConflictDoNothing().returning()
    if (created.length === 0) fail(409, 'Email is already taken')
    await startSession(req, res, user.id)
  })
  try {
    sendMail({ to: email, subject: 'Welcome', text: `Hello ${name},\n\nwelcome! Your account is ready.` })
  } catch (error) {
    console.error('Could not send the welcome email', error)
  }
  res.status(201).json({ user: publicUser(user) })
})

// Compared against when the email is unknown, so both cases take the same time.
const dummyHash = await hashPassword(randomToken())

auth.post('/login', async (req, res) => {
  const input = body(req)
  const email = normalizeEmail(input['email'])
  const password = input['password']
  if (!email || typeof password !== 'string' || password.length > 1000) fail(401, 'Wrong email or password')
  const attempts = `login:${req.ip}:${email}`
  limit(attempts, 10)
  limit(`login:${email}`, 100)

  const user = await db.select().from(users).where(eq(users.email, email!)).get()
  const correct = await verifyPassword(password as string, user?.passwordHash ?? dummyHash)
  if (!user || !correct) fail(401, 'Wrong email or password')

  await exclusive(async () => {
    // The password may have been reset while we were checking it.
    const current = await db.select().from(users).where(eq(users.id, user!.id)).get()
    if (current?.passwordHash !== user!.passwordHash) fail(401, 'Wrong email or password')
    const twoFactor = current!.totpSecret !== null
    await startSession(req, res, current!.id, twoFactor)
    forget(attempts)
    res.json(twoFactor ? { requiresTotp: true } : { user: publicUser(current!) })
  })
})

auth.post('/logout', async (req, res) => {
  await exclusive(() => endSession(req))
  res.clearCookie('sid', cookieOptions)
  res.json({})
})

// --- Two-factor ---

const backupHash = (code: string) => hmac('backup', code.toLowerCase().replace(/[^a-z0-9]/g, ''))

/** Second login step. `use` consumes the code and says whether it was right. */
async function secondStep(req: Request, res: Response, use: (user: User) => Promise<boolean>) {
  await exclusive(async () => {
    const { user } = (await findSession(req, true)) ?? fail(401, 'Log in with your password first')
    limit(`totp:${user.id}`, 10)
    if (!(await use(user))) fail(401, 'Wrong code')
    forget(`totp:${user.id}`)
    await startSession(req, res, user.id)
    res.json({ user: publicUser(user) })
  })
}

auth.post('/totp/verify', async (req, res) => {
  await secondStep(req, res, async (user) => {
    const secret = user.totpSecret && decrypt(user.totpSecret)
    const step = secret ? totpStep(secret, body(req)['code'], user.totpLastStep) : null
    if (step === null) return false
    await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
    return true
  })
})

auth.post('/totp/backup', async (req, res) => {
  await secondStep(req, res, async (user) => {
    const code = body(req)['code']
    if (typeof code !== 'string') return false
    const used = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, backupHash(code))))
      .returning()
    return used.length === 1
  })
})

auth.post('/totp/setup', async (req, res) => {
  const { user } = await requireSession(req)
  // Otherwise a stolen session could replace the owner's second factor.
  if (user.totpSecret) fail(409, 'Two-factor is already on')
  const secret = newTotpSecret()
  const setupToken = encrypt(JSON.stringify({ userId: user.id, secret, expiresAt: Date.now() + 10 * 60_000 }))
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  await exclusive(async () => {
    const { user } = await requireSession(req)
    if (user.totpSecret) fail(409, 'Two-factor is already on')
    limit(`enable:${user.id}`, 10)
    const { setupToken, code } = body(req)
    const json = typeof setupToken === 'string' ? decrypt(setupToken) : null
    const setup = json ? (JSON.parse(json) as { userId: string; secret: string; expiresAt: number }) : null
    if (!setup || setup.userId !== user.id || setup.expiresAt <= Date.now()) fail(400, 'Setup expired, start again')
    if (totpStep(setup!.secret, code) === null) fail(400, 'Wrong code')

    const codes = Array.from({ length: 10 }, () => randomBytes(8).toString('hex'))
    await db.batch([
      db.update(users).set({ totpSecret: encrypt(setup!.secret), totpLastStep: 0 }).where(eq(users.id, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: backupHash(c) }))),
    ])
    res.json({ backupCodes: codes })
  })
})

// --- Sessions ---

auth.get('/session', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireSession(req)
  const own = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
    .orderBy(desc(sessions.createdAt))
  res.json({ sessions: own })
})

auth.post('/sessions/revoke', async (req, res) => {
  await exclusive(async () => {
    const { user } = await requireSession(req)
    const { sessionId } = body(req)
    if (typeof sessionId !== 'string') fail(400, 'sessionId is needed')
    const revoked = await db
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId as string), eq(sessions.userId, user.id)))
      .returning()
    if (revoked.length === 0) fail(404, 'No such session')
    closeStreams(user.id, sessionId as string)
    res.json({})
  })
})

// --- Password reset ---

auth.post('/password-reset/request', async (req, res) => {
  const email = normalizeEmail(body(req)['email'])
  limit(`reset:${req.ip}`, 30)
  // The answer is the same whether or not the account exists.
  if (email && allow(`reset:${email}`, 5)) {
    const user = await db.select().from(users).where(eq(users.email, email)).get()
    if (user) {
      const token = randomToken()
      await exclusive(async () => {
        await db.insert(passwordResets).values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + 60 * 60_000 })
      })
      try {
        sendMail({
          to: user.email,
          subject: 'Reset your password',
          text: `Use this link within one hour to set a new password:\n\n${config.appUrl}/reset-password?token=${token}\n`,
        })
      } catch (error) {
        console.error('Could not send the password reset email', error)
      }
    }
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = body(req)
  limit(`confirm:${req.ip}`, 30)
  const valid = () => db
    .select()
    .from(passwordResets)
    .where(and(eq(passwordResets.tokenHash, sha256(String(token))), gt(passwordResets.expiresAt, Date.now())))
    .get()
  if (typeof token !== 'string' || !(await valid())) fail(400, 'Bad or expired token')
  const passwordHash = await hashPassword(newPassword(password))

  await exclusive(async () => {
    const reset = (await valid()) ?? fail(400, 'Bad or expired token')
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, reset.userId)),
      db.delete(passwordResets).where(eq(passwordResets.userId, reset.userId)),
      db.delete(sessions).where(eq(sessions.userId, reset.userId)),
    ])
    closeStreams(reset.userId)
    const user = await db.select().from(users).where(eq(users.id, reset.userId)).get()
    forget(`login:${req.ip}:${user!.email}`)
  })
  res.json({})
})
