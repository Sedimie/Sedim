import { and, desc, eq, gt, ne } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { config } from './config'
import * as crypto from './crypto'
import { db, locked } from './db'
import { backupCodes, resetTokens, sessions, users } from './db/schema'
import { closeSessions } from './events'
import { body, fail, length, limit, refund } from './http'
import { sendMail } from './mailer'
import { cookieOptions, endSession, findSession, requireUser, startSession } from './session'

export const auth = Router()

const MINUTE = 60_000
const QUARTER = 15 * MINUTE

/** Lower-cased ASCII address, or null. ASCII is checked before lower-casing on purpose. */
export function parseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim()
  const valid =
    email.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(email)
  return valid ? email.toLowerCase() : null
}

const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && length(value) >= 8 && value.length <= 1024

const publicUser = (u: { id: string; email: string }) => ({ id: u.id, email: u.email })

function mail(to: string, subject: string, text: string): void {
  try {
    sendMail({ to, subject, text })
  } catch (err) {
    console.error('could not send mail', err)
  }
}

auth.get('/csrf-token', (req, res) => {
  const existing: unknown = req.cookies['csrf']
  const nonce = typeof existing === 'string' && existing ? existing : crypto.randomToken()
  res.cookie('csrf', nonce, cookieOptions(req))
  res.json({ token: crypto.mac('csrf', nonce) })
})

auth.use((req, _res, next) => {
  if (req.method === 'POST') {
    const nonce: unknown = req.cookies['csrf']
    const token = req.get('x-csrf-token')
    if (typeof nonce !== 'string' || !token || !crypto.equal(token, crypto.mac('csrf', nonce)))
      fail(403, 'bad CSRF token')
  }
  next()
})

auth.post('/signup', async (req, res) => {
  limit(`signup:${req.ip}`, 200, 60 * MINUTE)
  const input = body(req)
  const email = parseEmail(input['email'])
  const password = input['password']
  const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
  if (!email) return fail(400, 'a valid email is required')
  if (!validPassword(password)) return fail(400, 'password must be at least 8 characters')
  if (!name || length(name) > 60 || /\p{Cc}/u.test(name)) fail(400, 'name must be 1 to 60 characters')
  if (input['acceptTerms'] !== true) fail(400, 'the terms must be accepted')

  const user = { id: randomUUID(), email, name, createdAt: Date.now() }
  const taken = async () => (await db.select({ id: users.id }).from(users).where(eq(users.email, email))).length > 0
  if (await locked(taken)) fail(409, 'email is already taken')
  const passwordHash = await crypto.hashPassword(password)
  await locked(async () => {
    if (await taken()) fail(409, 'email is already taken')
    await db.insert(users).values({ ...user, passwordHash })
    mail(email, 'Welcome', `Hi ${name},\n\nwelcome! Your account is ready.`)
    await startSession(req, res, user.id)
  })
  res.status(201).json({ user: publicUser(user) })
})

// Compared against when the email is unknown, so that both cases take as long.
const dummyHash = crypto.hashPassword(crypto.randomToken())

auth.post('/login', async (req, res) => {
  const input = body(req)
  const email = parseEmail(input['email'])
  const password = input['password']
  if (!email || typeof password !== 'string' || password.length > 1024) return fail(401, 'wrong email or password')

  const keys = [`login:${req.ip}:${email}`, `login-ip:${req.ip}`, `login-email:${email}`] as const
  limit(keys[0], 10, QUARTER)
  limit(keys[1], 100, QUARTER)
  limit(keys[2], 100, QUARTER)

  const byEmail = async () => (await db.select().from(users).where(eq(users.email, email)))[0]
  const found = await locked(byEmail)
  const ok = await crypto.checkPassword(password, found?.passwordHash ?? (await dummyHash))
  if (!found || !ok) return fail(401, 'wrong email or password')

  const user = await locked(async () => {
    const current = await byEmail()
    // The password may have been reset while we were checking it.
    if (!current || current.passwordHash !== found.passwordHash) return fail(401, 'wrong email or password')
    await startSession(req, res, current.id, current.totpSecret !== null)
    return current
  })
  keys.forEach(refund)
  res.json(user.totpSecret !== null ? { requiresTotp: true } : { user: publicUser(user) })
})

/** Completes a login that is waiting for its second factor. */
async function secondFactor(
  req: Request,
  res: Response,
  check: (user: typeof users.$inferSelect) => Promise<boolean>,
) {
  const user = await locked(async () => {
    const found = await findSession(req)
    if (!found || !found.session.pending || found.user.totpSecret === null) return fail(401, 'log in first')
    const key = `totp:${found.user.id}`
    limit(key, 10, QUARTER)
    if (!(await check(found.user))) fail(401, 'wrong code')
    refund(key)
    await startSession(req, res, found.user.id)
    return found.user
  })
  res.json({ user: publicUser(user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user) => {
    const secret = crypto.decrypt(user.totpSecret!)
    const step = secret ? crypto.totpStep(secret, body(req)['code']) : null
    // A code works for one login only.
    if (step === null || step <= user.totpLastStep) return false
    await db.update(users).set({ totpLastStep: step }).where(eq(users.id, user.id))
    return true
  }),
)

const backupHash = (userId: string, code: string) =>
  crypto.mac('backup', `${userId}:${code.toLowerCase().replace(/[\s-]/g, '')}`)

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user) => {
    const code = body(req)['code']
    if (typeof code !== 'string') return false
    const used = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, backupHash(user.id, code))))
      .returning()
    return used.length === 1
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user } = await locked(() => requireUser(req))
  // Replacing it here would let anyone holding a session take the account over.
  if (user.totpSecret !== null) fail(409, 'two-factor is already on')
  const secret = crypto.newTotpSecret()
  const setupToken = crypto.encrypt(JSON.stringify({ userId: user.id, secret, expiresAt: Date.now() + QUARTER }))
  res.json({ secret, setupToken })
})

auth.post('/totp/enable', async (req, res) => {
  const { setupToken, code } = body(req)
  const codes = Array.from({ length: 10 }, () => randomBytes(5).toString('hex'))
  await locked(async () => {
    const { user, session } = await requireUser(req)
    if (user.totpSecret !== null) fail(409, 'two-factor is already on')
    const opened = typeof setupToken === 'string' ? crypto.decrypt(setupToken) : null
    const setup = opened ? (JSON.parse(opened) as { userId: string; secret: string; expiresAt: number }) : null
    if (!setup || setup.userId !== user.id || setup.expiresAt < Date.now()) return fail(400, 'start the setup again')
    limit(`enable:${user.id}`, 20, QUARTER)
    if (crypto.totpStep(setup.secret, code) === null) fail(400, 'wrong code')

    // Other sessions never passed the second factor, so they end here.
    const others = and(eq(sessions.userId, user.id), ne(sessions.id, session.id))
    const ended = await db.select({ id: sessions.id }).from(sessions).where(others)
    await db.batch([
      db.update(users).set({ totpSecret: crypto.encrypt(setup.secret) }).where(eq(users.id, user.id)),
      db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
      db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: backupHash(user.id, c) }))),
      db.delete(sessions).where(others),
    ])
    closeSessions(ended.map((s) => s.id))
  })
  res.json({ backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await locked(() => endSession(req))
  res.clearCookie('sid', cookieOptions(req)).json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await locked(() => requireUser(req))
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const rows = await locked(async () => {
    const { user } = await requireUser(req)
    return db
      .select({ id: sessions.id, createdAt: sessions.createdAt })
      .from(sessions)
      .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
      .orderBy(desc(sessions.createdAt))
  })
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { sessionId } = body(req)
  await locked(async () => {
    const { user } = await requireUser(req)
    if (typeof sessionId !== 'string') return fail(400, 'sessionId is required')
    const gone = await db
      .delete(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
      .returning({ id: sessions.id })
    if (!gone.length) fail(404, 'no such session')
    closeSessions(gone.map((s) => s.id))
  })
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  limit(`reset-ip:${req.ip}`, 50, 60 * MINUTE)
  const email = parseEmail(body(req)['email'])
  await locked(async () => {
    if (!email) return
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (!user) return
    try {
      limit(`reset:${email}`, 5, 60 * MINUTE)
    } catch {
      return // answer the same, send nothing
    }
    const token = crypto.randomToken()
    await db.insert(resetTokens).values({
      tokenHash: crypto.mac('reset', token),
      userId: user.id,
      expiresAt: Date.now() + 60 * MINUTE,
    })
    mail(
      user.email,
      'Reset your password',
      `Set a new password here (valid for one hour):\n${config.appUrl}/reset-password?token=${token}`,
    )
  })
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const { token, password } = body(req)
  if (!validPassword(password)) return fail(400, 'password must be at least 8 characters')
  if (typeof token !== 'string') return fail(400, 'bad token')
  const find = async () => {
    const [row] = await db
      .select()
      .from(resetTokens)
      .where(and(eq(resetTokens.tokenHash, crypto.mac('reset', token)), gt(resetTokens.expiresAt, Date.now())))
    return row ?? fail(400, 'bad token')
  }
  await locked(find) // before the costly hash
  const passwordHash = await crypto.hashPassword(password)
  await locked(async () => {
    const { userId } = await find()
    const ended = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))
    await db.batch([
      db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
      db.delete(resetTokens).where(eq(resetTokens.userId, userId)),
      db.delete(sessions).where(eq(sessions.userId, userId)),
    ])
    closeSessions(ended.map((s) => s.id))
  })
  res.json({})
})
