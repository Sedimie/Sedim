import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { and, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from '../config'
import {
  decrypt, encrypt, hashBackupCode, hashPassword, isCsrfToken, newCsrfToken, randomToken, sha256,
  verifyPassword,
} from '../crypto'
import { db } from '../db/index'
import { backupCodes, invites, resetTokens, sessions, users } from '../db/schema'
import { emailField, field, HttpError, newPasswordField } from '../http'
import { sendMail } from '../mailer'
import { attempt, clear, refund } from '../ratelimit'
import {
  completeSession, cookieOptions, CSRF_COOKIE, endSession, findSession, requireSession, SESSION_COOKIE,
  startSession,
} from '../sessions'
import { base32, matchTotp } from '../totp'

const RESET_MS = 60 * 60_000
const TOO_MANY = 'Too many attempts, try again later'

export const auth = Router()

const publicUser = (user: { id: string; email: string }) => ({ id: user.id, email: user.email })

// Compared against when the email is unknown, so that both cases take as long.
const dummyHash = await hashPassword(randomToken())

auth.get('/csrf-token', (req, res) => {
  const existing: unknown = req.cookies?.[CSRF_COOKIE]
  const token = typeof existing === 'string' && isCsrfToken(existing) ? existing : newCsrfToken()
  res.cookie(CSRF_COOKIE, token, cookieOptions)
  res.json({ token })
})

function isBlocked(email: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return config.blockedDomains.some((blocked) => domain === blocked || domain.endsWith(`.${blocked}`))
}

auth.post('/signup', async (req, res) => {
  const email = emailField(req)
  const password = newPasswordField(req)
  const inviteCode = field(req, 'inviteCode')
  if (isBlocked(email)) throw new HttpError(403, 'This email domain is not allowed')

  const ipKey = `signup:${req.ip}`
  if (!attempt(ipKey, 30)) throw new HttpError(429, TOO_MANY)

  const codeHash = sha256(inviteCode)
  const unused = and(eq(invites.codeHash, codeHash), isNull(invites.usedBy))
  const [invite] = await db.select().from(invites).where(unused)
  // The bootstrap invite is for the admin alone.
  const misused = inviteCode === config.bootstrapInvite && email !== config.adminEmail
  if (!invite || misused) throw new HttpError(403, 'Invalid invite code')

  const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
  if (taken) throw new HttpError(409, 'Email already registered')

  const user = { id: randomUUID(), email, passwordHash: await hashPassword(password), totpSecret: null }
  // One transaction: the user is created only if the invite is still unused.
  await db.batch([
    db.run(sql`
      INSERT INTO ${users} (id, email, password_hash, totp_last_step, created_at)
      SELECT ${user.id}, ${email}, ${user.passwordHash}, 0, ${Date.now()}
      FROM ${invites} WHERE ${unused}
      ON CONFLICT (email) DO NOTHING
    `),
    db.update(invites)
      .set({ usedBy: user.id })
      .where(and(unused, sql`EXISTS (SELECT 1 FROM ${users} WHERE ${users.id} = ${user.id})`)),
  ])
  const [created] = await db.select({ id: users.id }).from(users).where(eq(users.id, user.id))
  if (!created) {
    // Lost a race: either for the email or for the invite.
    const [other] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    throw other ? new HttpError(409, 'Email already registered') : new HttpError(403, 'Invalid invite code')
  }
  refund(ipKey)
  await startSession(req, res, user, false)
  res.status(201).json({ user: publicUser(user) })
})

auth.post('/login', async (req, res) => {
  const email = field(req, 'email', 254).trim().toLowerCase()
  const password = field(req, 'password')
  const limits: [string, number][] = [
    [`login:${req.ip}:${email}`, 10],
    [`login-ip:${req.ip}`, 100],
    [`login-email:${email}`, 100],
  ]
  if (!limits.map(([key, max]) => attempt(key, max)).every(Boolean)) throw new HttpError(429, TOO_MANY)

  const [user] = await db.select().from(users).where(eq(users.email, email))
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash)
  const pending = !!user?.totpSecret
  if (!user || !ok || !(await startSession(req, res, user, pending))) {
    throw new HttpError(401, 'Wrong email or password')
  }
  limits.forEach(([key]) => refund(key))
  res.json(pending ? { requiresTotp: true } : { user: publicUser(user) })
})

/** The second login step. `consume` checks the code and uses it up atomically. */
async function secondFactor(
  req: Request,
  res: Response,
  consume: (user: typeof users.$inferSelect, code: string) => Promise<boolean>,
) {
  const found = await findSession(req, true)
  if (!found) throw new HttpError(401, 'Log in with your password first')
  const code = field(req, 'code', 64)
  // Per user, so that logging in again does not buy more guesses.
  const key = `totp:${found.user.id}`
  if (!attempt(key, 5)) throw new HttpError(429, TOO_MANY)
  if (!(await consume(found.user, code)) || !(await completeSession(req, res))) {
    throw new HttpError(401, 'Invalid code')
  }
  clear(key)
  res.json({ user: publicUser(found.user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const step = user.totpSecret ? matchTotp(decrypt(user.totpSecret), code.replace(/\s/g, '')) : undefined
    if (step === undefined) return false
    const rows = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), lt(users.totpLastStep, step)))
      .returning({ id: users.id })
    return rows.length > 0
  }),
)

const normalizeBackupCode = (code: string) => code.replace(/[\s-]/g, '').toUpperCase()

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const rows = await db
      .delete(backupCodes)
      .where(and(
        eq(backupCodes.codeHash, hashBackupCode(user.id, normalizeBackupCode(code))),
        eq(backupCodes.userId, user.id),
      ))
      .returning({ userId: backupCodes.userId })
    return rows.length > 0
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user, session } = await requireSession(req)
  const secret = randomBytes(20)
  const codes = Array.from({ length: 10 }, () => base32(randomBytes(10)))
  await db.batch([
    db.update(users).set({ totpSecret: encrypt(secret), totpLastStep: 0 }).where(eq(users.id, user.id)),
    db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
    db.insert(backupCodes).values(codes.map((c) => ({ codeHash: hashBackupCode(user.id, c), userId: user.id }))),
    // Other sessions were opened without this second factor.
    db.delete(sessions).where(and(eq(sessions.userId, user.id), ne(sessions.id, session.id))),
  ])
  res.json({ secret: base32(secret), backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await endSession(req)
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.json({})
})

auth.get('/session', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireSession(req)
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expiresAt, Date.now())))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { user } = await requireSession(req)
  const id = field(req, 'sessionId')
  // Scoped to the owner: another user's session id has no effect.
  await db.delete(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, user.id)))
  res.json({})
})

async function sendResetLink(email: string): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (!user) return
  const token = randomToken()
  await db.insert(resetTokens).values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + RESET_MS })
  const link = new URL('/reset-password', config.appUrl)
  link.searchParams.set('token', token)
  sendMail({
    to: user.email,
    subject: 'Reset your password',
    text: `Reset your password within one hour:\n${link}\n\nIf you did not ask for this, ignore this email.`,
  })
}

auth.post('/password-reset/request', async (req, res) => {
  const email = emailField(req)
  if (!attempt(`reset-ip:${req.ip}`, 20)) throw new HttpError(429, TOO_MANY)
  // The answer and its timing are the same whether or not the account exists.
  const floor = sleep(250)
  if (attempt(`reset:${email}`, 3)) {
    await sendResetLink(email).catch((err) => console.error('Could not send reset email', err))
  }
  await floor
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  const hash = sha256(field(req, 'token'))
  const password = newPasswordField(req)
  const valid = and(eq(resetTokens.tokenHash, hash), gt(resetTokens.expiresAt, Date.now()))
  const [found] = await db
    .select({ email: users.email })
    .from(resetTokens)
    .innerJoin(users, eq(users.id, resetTokens.userId))
    .where(valid)
  if (!found) throw new HttpError(400, 'Invalid or expired token')

  const passwordHash = await hashPassword(password)
  const owner = sql`(SELECT ${resetTokens.userId} FROM ${resetTokens} WHERE ${valid})`
  // One transaction: set the password, log out everywhere, void all reset links.
  const [updated] = await db.batch([
    db.update(users).set({ passwordHash }).where(eq(users.id, owner)).returning({ id: users.id }),
    db.delete(sessions).where(eq(sessions.userId, owner)),
    db.delete(resetTokens).where(eq(resetTokens.userId, owner)),
  ])
  if (updated.length === 0) throw new HttpError(400, 'Invalid or expired token')
  clear(`login:${req.ip}:${found.email}`)
  clear(`login-email:${found.email}`)
  res.json({})
})
