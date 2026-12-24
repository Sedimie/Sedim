import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { config } from '../config'
import {
  base32Encode,
  decrypt,
  encrypt,
  hashBackupCode,
  hashPassword,
  hmac,
  matchTotp,
  newBackupCode,
  randomToken,
  safeEqual,
  sha256,
  verifyPassword,
} from '../crypto'
import { issueCsrfToken } from '../csrf'
import { db } from '../db/index'
import { backupCodes, invites, passwordResets, sessions, users } from '../db/schema'
import { isBlocked, normalizeEmail } from '../email'
import { field, HttpError } from '../http'
import { sendMail } from '../mailer'
import { allow, clearPrefix, limit, refund } from '../rate-limit'
import { endSession, requirePending, requireUser, startSession, type User } from '../session'

const RESET_MS = 60 * 60_000
// Checked when the email is unknown, so both login failures take the same time.
const dummyHash = await hashPassword(randomToken())

const publicUser = (user: User) => ({ id: user.id, email: user.email })

function newPassword(body: unknown): string {
  const password = field(body, 'password', 128)
  if (password.length < 8) throw new HttpError(400, 'password must be 8 to 128 characters')
  return password
}

export const auth = Router()

auth.get('/csrf-token', issueCsrfToken)

auth.post('/signup', async (req, res) => {
  const email = normalizeEmail(field(req.body, 'email', 320))
  if (!email) throw new HttpError(400, 'invalid email')
  const password = newPassword(req.body)
  const inviteCode = field(req.body, 'inviteCode')
  if (isBlocked(email, config.blockedDomains)) throw new HttpError(403, 'email domain is not allowed')

  const key = `signup:${req.ip}`
  limit(key, 50)

  const inviteHash = hmac('invite', inviteCode)
  const isBootstrap = config.bootstrapInvite !== null && safeEqual(inviteHash, hmac('invite', config.bootstrapInvite))
  const badInvite = new HttpError(403, 'invalid invite code')
  // Addresses are not verified, so only the bootstrap invite may claim the admin's.
  if (email === config.adminEmail && !isBootstrap) throw badInvite
  if (!isBootstrap) {
    const [invite] = await db.select().from(invites).where(eq(invites.codeHash, inviteHash))
    if (!invite) throw badInvite
  }
  const [used] = await db.select({ id: users.id }).from(users).where(eq(users.inviteHash, inviteHash))
  if (used) throw badInvite
  const taken = new HttpError(409, 'email already taken')
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
  if (existing) throw taken

  // The unique constraints settle races between concurrent signups.
  const [user] = await db
    .insert(users)
    .values({
      id: randomUUID(),
      email,
      passwordHash: await hashPassword(password),
      inviteHash,
      createdAt: Date.now(),
    })
    .onConflictDoNothing()
    .returning()
  if (!user) {
    const [winner] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    throw winner ? taken : badInvite
  }
  refund(key)
  await startSession(req, res, user, false)
  res.status(201).json({ user: publicUser(user) })
})

auth.post('/login', async (req, res) => {
  const rawEmail = field(req.body, 'email', 320)
  const password = field(req.body, 'password', 128)
  const email = normalizeEmail(rawEmail)

  const accountKey = `login:${email}|${req.ip}`
  const ipKey = `login-ip:${req.ip}`
  limit(ipKey, 100)
  limit(accountKey, 10)

  const [user] = email ? await db.select().from(users).where(eq(users.email, email)) : []
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash)
  if (!user || !ok) throw new HttpError(401, 'wrong email or password')
  refund(ipKey)
  refund(accountKey)

  const needsTotp = user.totpSecret !== null
  await startSession(req, res, user, needsTotp)
  res.json(needsTotp ? { requiresTotp: true } : { user: publicUser(user) })
})

/** Shared by both second factors: rate limit per account, then swap the pending session for a real one. */
async function secondFactor(req: Request, res: Response, check: (user: User, code: string) => Promise<boolean>) {
  const { session, user } = await requirePending(req)
  const code = (req.body as { code?: unknown } | undefined)?.code
  const key = `totp:${user.id}`
  limit(key, 5)
  if (typeof code !== 'string' || code.length > 64 || !(await check(user, code))) {
    throw new HttpError(401, 'wrong code')
  }
  refund(key)
  const claimed = await db.delete(sessions).where(eq(sessions.id, session.id)).returning()
  if (claimed.length === 0) throw new HttpError(401, 'no login in progress')
  await startSession(req, res, user, false)
  res.json({ user: publicUser(user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const step = user.totpSecret === null ? null : matchTotp(decrypt(user.totpSecret), code.replace(/\s/g, ''))
    if (step === null) return false
    const fresh = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), lt(users.totpLastStep, step)))
      .returning({ id: users.id })
    return fresh.length > 0
  }),
)

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const spent = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.userId, user.id), eq(backupCodes.codeHash, hashBackupCode(user.id, code))))
      .returning()
    return spent.length > 0
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user } = await requireUser(req)
  const secret = base32Encode(randomBytes(20))
  const codes = Array.from({ length: 10 }, newBackupCode)
  // Only when off: a stolen session must not be able to replace an existing second factor.
  // One transaction, so two-factor is never on without its backup codes.
  const rows = sql.join(
    codes.map((c) => sql`(${hashBackupCode(user.id, c)})`),
    sql`, `,
  )
  const [, enabled] = await db.batch([
    db.run(sql`insert into ${backupCodes} (code_hash, user_id)
      select column1, ${user.id} from (values ${rows})
      where exists (select 1 from ${users} where ${users.id} = ${user.id} and ${users.totpSecret} is null)`),
    db
      .update(users)
      .set({ totpSecret: encrypt(secret), totpLastStep: 0 })
      .where(and(eq(users.id, user.id), isNull(users.totpSecret)))
      .returning({ id: users.id }),
  ])
  if (enabled.length === 0) throw new HttpError(409, 'two-factor is already on')
  res.json({ secret, backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await endSession(req, res)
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
    .where(
      and(
        eq(sessions.userId, user.id),
        eq(sessions.passwordVersion, user.passwordVersion),
        eq(sessions.pending, false),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
    .orderBy(asc(sessions.createdAt))
  res.json({ sessions: rows.map((row) => ({ id: row.id, createdAt: new Date(row.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { user } = await requireUser(req)
  const sessionId = field(req.body, 'sessionId')
  // Scoped to the caller. An unknown id answers the same, revealing nothing.
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
  res.json({})
})

async function sendResetMail(email: string): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (!user) return
  const token = randomToken()
  await db
    .insert(passwordResets)
    .values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + RESET_MS })
  sendMail({
    to: user.email,
    subject: 'Reset your password',
    text: `Reset your password within one hour:\n${config.appUrl}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`,
  })
}

auth.post('/password-reset/request', (req, res) => {
  const email = normalizeEmail(field(req.body, 'email', 320))
  limit(`reset-ip:${req.ip}`, 30)
  res.json({})
  // Done after responding, so timing and errors do not reveal whether the account exists.
  if (email && allow(`reset:${email}`, 3)) {
    sendResetMail(email).catch((err: unknown) => {
      console.error('password reset email failed:', (err as Error).cause ?? err)
    })
  }
})

auth.post('/password-reset/confirm', async (req, res) => {
  const token = field(req.body, 'token')
  const password = newPassword(req.body)
  const [reset] = await db
    .delete(passwordResets)
    .where(and(eq(passwordResets.tokenHash, sha256(token)), gt(passwordResets.expiresAt, Date.now())))
    .returning()
  if (!reset) throw new HttpError(400, 'invalid or expired token')

  const passwordHash = await hashPassword(password)
  const [updated] = await db.batch([
    db
      .update(users)
      .set({ passwordHash, passwordVersion: sql`${users.passwordVersion} + 1` })
      .where(eq(users.id, reset.userId))
      .returning({ email: users.email }),
    db.delete(sessions).where(eq(sessions.userId, reset.userId)),
    db.delete(passwordResets).where(eq(passwordResets.userId, reset.userId)),
  ])
  if (updated[0]) clearPrefix(`login:${updated[0].email}|`)
  res.json({})
})
