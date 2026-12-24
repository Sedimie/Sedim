import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, gt } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from './config'
import { db } from './db/index'
import { backupCodes, passwordResets, sessions, users } from './db/schema'
import { closeStreams } from './events'
import { decrypt, encrypt, hashPassword, hmac, randomToken, safeEqual, sha256, verifyPassword } from './lib/crypto'
import { charCount, HttpError, jsonBody, parseEmail } from './lib/http'
import { clearLimit, limit, refundLimit } from './lib/limit'
import { exclusive } from './lib/lock'
import { matchTotp, newTotpSecret } from './lib/totp'
import { sendMail } from './mailer'
import {
  clearSessionCookie,
  cookieOptions,
  endSession,
  findSession,
  requireUser,
  startSession,
  type User,
} from './session'

const RESET_MS = 60 * 60_000
const SETUP_MS = 10 * 60_000
const CSRF_COOKIE = 'csrf'

export const auth = Router()

const publicUser = (user: Pick<User, 'id' | 'email'>) => ({ id: user.id, email: user.email })

function validPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) {
    throw new HttpError(400, 'The password needs 8 to 200 characters')
  }
  return value
}

/** Email is best effort: a mail failure must not undo or reveal what happened. */
function mail(message: Parameters<typeof sendMail>[0]): void {
  try {
    sendMail(message)
  } catch (err) {
    console.error('Could not send an email', err)
  }
}

// CSRF: a signed token that must arrive both as a cookie and as a header.
const isSignedCsrf = (token: string) => {
  const [nonce, signature] = token.split('.')
  return !!nonce && !!signature && safeEqual(signature, hmac('csrf', nonce))
}

auth.get('/csrf-token', (req, res) => {
  const existing: unknown = req.cookies?.[CSRF_COOKIE]
  let token = typeof existing === 'string' && isSignedCsrf(existing) ? existing : null
  if (!token) {
    const nonce = randomToken(24)
    token = `${nonce}.${hmac('csrf', nonce)}`
  }
  res.cookie(CSRF_COOKIE, token, cookieOptions(req))
  res.json({ token })
})

auth.use((req, _res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next()
  const header = req.get('x-csrf-token')
  const cookie: unknown = req.cookies?.[CSRF_COOKIE]
  if (!header || typeof cookie !== 'string' || !safeEqual(header, cookie) || !isSignedCsrf(header)) {
    throw new HttpError(403, 'Missing or wrong CSRF token')
  }
  next()
})

auth.post('/signup', async (req, res) => {
  limit(`signup:${req.ip}`, 500, 60 * 60_000)
  const body = jsonBody(req)
  const email = parseEmail(body['email'])
  if (!email) throw new HttpError(400, 'A valid email is required')
  const password = validPassword(body['password'])
  const name = typeof body['name'] === 'string' ? body['name'].trim() : ''
  if (!name || charCount(name) > 60) throw new HttpError(400, 'The name needs 1 to 60 characters')
  if (body['acceptTerms'] !== true) throw new HttpError(400, 'You must accept the terms')

  const passwordHash = await hashPassword(password)
  const id = randomUUID()
  await exclusive(async () => {
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (taken) throw new HttpError(409, 'That email is already registered')
    const now = Date.now()
    await db.insert(users).values({ id, email, name, passwordHash, termsAcceptedAt: now, createdAt: now })
    await startSession(req, res, id)
  })
  mail({ to: email, subject: 'Welcome', text: `Hi ${name}, welcome! Your account is ready.` })
  res.status(201).json({ user: { id, email } })
})

// Compared against when no account exists, so that both cases take the same time.
const dummyHash = hashPassword(randomToken())

auth.post('/login', async (req, res) => {
  const body = jsonBody(req)
  const email = parseEmail(body['email'])
  const password = body['password']
  if (!email || typeof password !== 'string' || password.length > 200) {
    throw new HttpError(401, 'Wrong email or password')
  }
  const ipKey = `login-ip:${req.ip}`
  const pairKey = `login:${req.ip}:${email}`
  const emailKey = `login-email:${email}`
  limit(ipKey, 300)
  limit(pairKey, 10)
  limit(emailKey, 50)

  const [user] = await db.select().from(users).where(eq(users.email, email))
  const correct = await verifyPassword(password, user?.passwordHash ?? (await dummyHash))
  if (!user || !correct) throw new HttpError(401, 'Wrong email or password')

  const needsTotp = await exclusive(async () => {
    // The password may have been reset while we were hashing.
    const [current] = await db.select().from(users).where(eq(users.id, user.id))
    if (current?.passwordHash !== user.passwordHash) throw new HttpError(401, 'Wrong email or password')
    await startSession(req, res, user.id, current.totpSecret !== null)
    return current.totpSecret !== null
  })
  clearLimit(pairKey)
  refundLimit(emailKey)
  refundLimit(ipKey)
  res.json(needsTotp ? { requiresTotp: true } : { user: publicUser(user) })
})

/** The second step of a login: `check` consumes the code if it is right. */
async function secondFactor(req: Request, res: Response, check: (user: User, code: string) => Promise<boolean>) {
  const code = jsonBody(req)['code']
  const user = await exclusive(async () => {
    const found = await findSession(req)
    if (!found?.session.pending) throw new HttpError(401, 'Log in with your password first')
    const key = `totp:${found.user.id}`
    limit(key, 10)
    if (typeof code !== 'string' || !(await check(found.user, code))) throw new HttpError(401, 'Wrong code')
    clearLimit(key)
    await startSession(req, res, found.user.id)
    return found.user
  })
  res.json({ user: publicUser(user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const secret = user.totpSecret && decrypt('totp', user.totpSecret)
    if (!secret) return false
    const step = matchTotp(secret, code.replace(/\s/g, ''), user.totpLastStep)
    if (step === null) return false
    await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
    return true
  }),
)

const hashBackupCode = (code: string) => hmac('backup-code', code.toLowerCase().replace(/[\s-]/g, ''))

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const used = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, hashBackupCode(code))))
      .returning()
    return used.length === 1
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user, session } = await requireUser(req)
  // Otherwise a stolen session could swap in its own authenticator.
  if (user.totpSecret) throw new HttpError(400, 'Two-factor is already on')
  const secret = newTotpSecret()
  const setupToken = encrypt(
    'totp-setup',
    JSON.stringify({ secret, sessionId: session.id, expiresAt: Date.now() + SETUP_MS }),
  )
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  const { setupToken, code } = jsonBody(req)
  const codes = Array.from({ length: 10 }, () => randomBytes(5).toString('hex').replace(/^(.{5})/, '$1-'))
  await exclusive(async () => {
    const { user, session } = await requireUser(req)
    if (user.totpSecret) throw new HttpError(400, 'Two-factor is already on')
    const opened = typeof setupToken === 'string' ? decrypt('totp-setup', setupToken) : null
    const setup = opened ? (JSON.parse(opened) as { secret: string; sessionId: string; expiresAt: number }) : null
    if (!setup || setup.sessionId !== session.id || setup.expiresAt <= Date.now()) {
      throw new HttpError(400, 'The setup has expired, start again')
    }
    limit(`totp-enable:${user.id}`, 20)
    if (typeof code !== 'string' || matchTotp(setup.secret, code.replace(/\s/g, '')) === null) {
      throw new HttpError(400, 'Wrong code')
    }
    await db.batch([
      db.update(users).set({ totpSecret: encrypt('totp', setup.secret) }).where(eq(users.id, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: hashBackupCode(c) }))),
    ])
  })
  res.json({ backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  const found = await findSession(req)
  if (found) await exclusive(() => endSession(found.session))
  clearSessionCookie(req, res)
  res.json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await requireUser(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireUser(req)
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
    .orderBy(asc(sessions.createdAt))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { user } = await requireUser(req)
  const { sessionId } = jsonBody(req)
  // Scoped to the caller: someone else's session id does nothing.
  if (typeof sessionId === 'string') await exclusive(() => endSession({ id: sessionId, userId: user.id }))
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  limit(`reset-ip:${req.ip}`, 100, 60 * 60_000)
  const email = parseEmail(jsonBody(req)['email'])
  const [user] = email ? await db.select().from(users).where(eq(users.email, email)) : []
  let allowed = !!user
  // Silently stop mail bombing. The answer is the same whether or not the account exists.
  if (user) {
    try {
      limit(`reset:${user.id}`, 5)
    } catch {
      allowed = false
    }
  }
  if (user && allowed) {
    const token = randomToken()
    await exclusive(() =>
      db.batch([
        db.delete(passwordResets).where(eq(passwordResets.userId, user.id)),
        db.insert(passwordResets).values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + RESET_MS }),
      ]),
    )
    mail({
      to: user.email,
      subject: 'Reset your password',
      text: `Open this link within one hour to set a new password:\n${config.appUrl}/reset-password?token=${token}`,
    })
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const body = jsonBody(req)
  const token = body['token']
  const password = validPassword(body['password'])
  if (typeof token !== 'string') throw new HttpError(400, 'Invalid or expired token')

  const findReset = async () => {
    const [reset] = await db
      .select()
      .from(passwordResets)
      .where(and(eq(passwordResets.tokenHash, sha256(token)), gt(passwordResets.expiresAt, Date.now())))
    if (!reset) throw new HttpError(400, 'Invalid or expired token')
    return reset
  }
  await findReset() // Cheap check before the expensive hash.
  const passwordHash = await hashPassword(password)

  await exclusive(async () => {
    const { userId } = await findReset()
    // Every session ends. Two-factor stays on: a mailbox alone must not get past it.
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
      db.delete(passwordResets).where(eq(passwordResets.userId, userId)),
      db.delete(sessions).where(eq(sessions.userId, userId)),
    ])
    closeStreams(userId)
    clearLimit(`login-email:${(await db.select().from(users).where(eq(users.id, userId)))[0]!.email}`)
  })
  res.json({})
})
