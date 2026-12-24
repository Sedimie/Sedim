import { randomBytes, randomUUID } from 'node:crypto'
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from '../config'
import { decrypt, encrypt, hashPassword, mac, randomToken, sha256, verifyPassword } from '../crypto'
import { db } from '../db/index'
import { backupCodes, invites, resetTokens, sessions, users } from '../db/schema'
import { field, HttpError } from '../http'
import { sendMail } from '../mailer'
import { clear, enforce, refund, take } from '../rateLimit'
import { completeSession, endSession, issueCsrfToken, requireAuth, requirePending, startSession } from '../session'
import { base32Encode, matchTotp } from '../totp'
import { isBlocked, parseEmail, validPassword } from '../validate'

const MINUTE = 60_000
const RESET_MS = 60 * MINUTE

export const auth = Router()

const publicUser = (u: { id: string; email: string }) => ({ id: u.id, email: u.email })
// Compared against when the email is unknown, so both cases take the same time.
const dummyHash = await hashPassword(randomToken())

const findByEmail = async (email: string) => (await db.select().from(users).where(eq(users.email, email)))[0]

auth.get('/csrf-token', (req, res) => {
  res.json({ token: issueCsrfToken(req, res) })
})

auth.post('/signup', async (req, res) => {
  const email = parseEmail(field(req, 'email'))
  const password = field(req, 'password')
  const inviteCode = field(req, 'inviteCode')
  if (!email || !validPassword(password) || !inviteCode) {
    throw new HttpError(400, 'A valid email, a password of 8 to 1024 characters and an invite code are required')
  }
  const ipKey = `signup:${req.ip}`
  enforce(ipKey, 30, 15 * MINUTE)
  if (isBlocked(email)) throw new HttpError(403, 'This email domain is not allowed')

  // The invite is checked first so that only invite holders can learn whether an email is taken.
  const unused = and(eq(invites.codeHash, sha256(inviteCode)), isNull(invites.usedBy))
  if ((await db.select().from(invites).where(unused)).length === 0) throw new HttpError(403, 'Invalid invite code')
  if (await findByEmail(email)) throw new HttpError(409, 'Email is already taken')

  const id = randomUUID()
  const passwordHash = await hashPassword(password)
  // One transaction: the user is created only if the invite is still unused.
  const [inserted] = await db
    .batch([
      db.run(sql`
        insert into ${users} (id, email, password_hash, created_at)
        select ${id}, ${email}, ${passwordHash}, ${Date.now()}
        where exists (select 1 from ${invites} where ${unused})`),
      db.update(invites).set({ usedBy: id }).where(unused),
    ])
    .catch(async (err: unknown) => {
      if (await findByEmail(email)) throw new HttpError(409, 'Email is already taken')
      throw err
    })
  if (inserted.rowsAffected !== 1) throw new HttpError(403, 'Invalid invite code')

  refund(ipKey)
  await startSession(req, res, { id, passwordHash }, false)
  res.status(201).json({ user: { id, email } })
})

auth.post('/login', async (req, res) => {
  const email = parseEmail(field(req, 'email'))
  const password = field(req, 'password')
  if (!email || !password || password.length > 1024) throw new HttpError(401, 'Invalid email or password')

  const ipKey = `login-ip:${req.ip}`
  const pairKey = `login:${email}:${req.ip}`
  const emailKey = `login-email:${email}`
  enforce(ipKey, 100, 15 * MINUTE)
  enforce(pairKey, 10, 15 * MINUTE)
  enforce(emailKey, 100, 15 * MINUTE)

  const user = await findByEmail(email)
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash)
  if (!user || !ok) throw new HttpError(401, 'Invalid email or password')
  refund(ipKey)
  refund(emailKey)
  clear(pairKey)

  const needsTotp = user.totpSecret !== null
  await startSession(req, res, user, needsTotp)
  res.json(needsTotp ? { requiresTotp: true } : { user: publicUser(user) })
})

/** Shared by both second-factor routes. `check` must consume the code atomically. */
async function secondFactor(
  req: Request,
  res: Response,
  check: (user: typeof users.$inferSelect, code: string) => Promise<boolean>,
) {
  const { user, session } = await requirePending(req)
  // Keyed by user, so logging in again does not buy more guesses.
  const key = `2fa:${user.id}`
  enforce(key, 5, 5 * MINUTE)
  const code = field(req, 'code')
  if (!code || code.length > 64 || !(await check(user, code.replace(/[\s-]/g, '')))) {
    throw new HttpError(401, 'Invalid code')
  }
  clear(key)
  await completeSession(res, session.id)
  res.json({ user: publicUser(user) })
}

const backupHash = (userId: string, code: string) => mac('backup', `${userId}:${code.toLowerCase()}`)

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    if (!user.totpSecret) return false
    const step = matchTotp(decrypt(user.totpSecret), code)
    if (step === null) return false
    const rows = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
      .returning({ id: users.id })
    return rows.length === 1
  }),
)

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const rows = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, backupHash(user.id, code))))
      .returning({ userId: backupCodes.userId })
    return rows.length === 1
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user, session } = await requireAuth(req)
  // A session from before two-factor was turned on must not be able to replace it.
  if (user.totpSecret && !session.mfa) throw new HttpError(401, 'Log in again with two-factor to change it')

  const secret = base32Encode(randomBytes(20))
  const codes = Array.from({ length: 10 }, () => randomBytes(10).toString('hex'))
  await db.batch([
    db.update(users).set({ totpSecret: encrypt(secret), totpLastStep: null }).where(eq(users.id, user.id)),
    db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
    db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: backupHash(user.id, c) }))),
    db.update(sessions).set({ mfa: true }).where(eq(sessions.id, session.id)),
  ])
  res.json({ secret, backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await endSession(req, res)
  res.json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await requireAuth(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireAuth(req)
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
    .orderBy(desc(sessions.createdAt))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { user } = await requireAuth(req)
  const sessionId = field(req, 'sessionId')
  if (!sessionId) throw new HttpError(400, 'sessionId is required')
  // Scoped to the caller; an unknown or foreign id is a silent no-op.
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  enforce(`reset-ip:${req.ip}`, 30, 60 * MINUTE)
  const email = parseEmail(field(req, 'email'))
  if (!email) throw new HttpError(400, 'A valid email is required')

  // The answer is the same whether or not the account exists or is over its mail limit.
  const user = take(`reset:${email}`, 5, 60 * MINUTE) ? await findByEmail(email) : undefined
  if (user) {
    try {
      const token = randomToken()
      const expiresAt = Date.now() + RESET_MS
      await db.batch([
        db.delete(resetTokens).where(eq(resetTokens.userId, user.id)),
        db.insert(resetTokens).values({ userId: user.id, tokenHash: mac('reset', token), expiresAt }),
      ])
      sendMail({
        to: user.email,
        subject: 'Reset your password',
        text: `Reset your password (link valid for one hour):\n${config.appUrl}/reset-password?token=${token}`,
      })
    } catch (err) {
      console.error('Could not send password reset', err)
    }
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const ipKey = `confirm:${req.ip}`
  enforce(ipKey, 30, 15 * MINUTE)
  const token = field(req, 'token')
  const password = field(req, 'password')
  if (!token) throw new HttpError(400, 'Invalid or expired token')
  if (!validPassword(password)) throw new HttpError(400, 'Password must be 8 to 1024 characters')

  const valid = and(eq(resetTokens.tokenHash, mac('reset', token)), gt(resetTokens.expiresAt, Date.now()))
  const [row] = await db.select().from(resetTokens).where(valid)
  if (!row) throw new HttpError(400, 'Invalid or expired token')

  const passwordHash = await hashPassword(password)
  const owner = db.select({ id: resetTokens.userId }).from(resetTokens).where(valid)
  // One transaction: set the password, log out everywhere, burn the token.
  const [updated] = await db.batch([
    db.update(users).set({ passwordHash }).where(sql`${users.id} in ${owner}`).returning({ id: users.id }),
    db.delete(sessions).where(sql`${sessions.userId} in ${owner}`),
    db.delete(resetTokens).where(eq(resetTokens.userId, row.userId)),
  ])
  if (updated.length !== 1) throw new HttpError(400, 'Invalid or expired token')
  refund(ipKey)
  res.json({})
})
