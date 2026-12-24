import { and, asc, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { config } from '../config'
import {
  base32, decryptSecret, encryptSecret, hashBackupCode, hashPassword,
  matchTotp, randomToken, sha256, verifyPassword,
} from '../crypto'
import { db } from '../db'
import { backupCodes, invites, resetTokens, sessions, users } from '../db/schema'
import {
  HttpError, clearSessionCookie, destroySession, field, findSession,
  issueCsrfToken, requireSession, startSession,
} from '../http'
import { sendMail } from '../mailer'
import { allow, attempt } from '../rate-limit'
import { isBlockedDomain, normalizeEmail, validPassword } from '../validate'

export const auth = Router()

const RESET_TTL = 30 * 60 * 1000
/** Verified against when the email is unknown, so timing does not reveal accounts. */
const dummyHash = hashPassword(randomToken())

const publicUser = (user: { id: string; email: string }) => ({ id: user.id, email: user.email })

auth.get('/csrf-token', (req, res) => {
  res.json({ token: issueCsrfToken(req, res) })
})

auth.post('/signup', async (req, res) => {
  const refund = attempt(`signup:${req.ip}`, 20)
  const email = normalizeEmail(field(req, 'email'))
  const password = field(req, 'password')
  const inviteCode = field(req, 'inviteCode')
  if (!email || !validPassword(password) || !inviteCode) {
    throw new HttpError(400, 'A valid email, a password of 8 to 200 characters and an invite code are required')
  }
  if (isBlockedDomain(email)) throw new HttpError(403, 'This email domain is not allowed')

  const codeHash = sha256(inviteCode)
  const unused = and(eq(invites.codeHash, codeHash), isNull(invites.usedBy))
  const [invite] = await db.select().from(invites).where(unused)
  if (!invite) throw new HttpError(403, 'Invalid invite code')
  const [existing] = await db.select().from(users).where(eq(users.email, email))
  if (existing) throw new HttpError(409, 'Email already registered')

  const id = randomUUID()
  const passwordHash = await hashPassword(password)
  // One atomic batch: the user exists only if the invite was still unused.
  await db.batch([
    db.run(sql`insert into users (id, email, password_hash, created_at)
      select ${id}, ${email}, ${passwordHash}, ${Date.now()}
      where exists (select 1 from invites where code_hash = ${codeHash} and used_by is null)
      on conflict (email) do nothing`),
    db.run(sql`update invites set used_by = ${id}
      where code_hash = ${codeHash} and used_by is null
      and exists (select 1 from users where id = ${id})`),
  ])
  const [user] = await db.select().from(users).where(eq(users.id, id))
  if (!user) {
    const [stillUnused] = await db.select().from(invites).where(unused)
    throw stillUnused ? new HttpError(409, 'Email already registered') : new HttpError(403, 'Invalid invite code')
  }
  await startSession(req, res, id)
  refund()
  res.status(201).json({ user: publicUser(user) })
})

auth.post('/login', async (req, res) => {
  const email = normalizeEmail(field(req, 'email'))
  const password = field(req, 'password')
  if (!email || !password || password.length > 200) throw new HttpError(401, 'Invalid email or password')
  const refundIp = attempt(`login-ip:${req.ip}`, 100)
  const refundPair = attempt(`login:${req.ip}:${email}`, 10)

  const [user] = await db.select().from(users).where(eq(users.email, email))
  const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash))
  if (!user || !ok) throw new HttpError(401, 'Invalid email or password')
  refundIp()
  refundPair()

  const pending = user.totpSecret !== null
  await startSession(req, res, user.id, { pending, passwordHash: user.passwordHash })
  res.json(pending ? { requiresTotp: true } : { user: publicUser(user) })
})

/** Shared second step of login. consume() must atomically use up the code. */
async function secondFactor(
  req: Request,
  res: Response,
  consume: (user: typeof users.$inferSelect, code: string) => Promise<boolean>,
) {
  const found = await findSession(req, true)
  if (!found) throw new HttpError(401, 'Log in with your password first')
  // Keyed by user, so logging in again does not buy more guesses.
  const refund = attempt(`totp:${found.user.id}`, 5)
  const code = field(req, 'code').replace(/[\s-]/g, '').toLowerCase()
  if (!(await consume(found.user, code))) throw new HttpError(401, 'Invalid code')
  refund()
  await startSession(req, res, found.user.id, { passwordHash: found.user.passwordHash })
  res.json({ user: publicUser(found.user) })
}

auth.post('/totp/verify', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    if (!user.totpSecret) return false
    const step = matchTotp(decryptSecret(user.totpSecret), code)
    if (step === null) return false
    const claimed = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), lt(users.totpLastStep, step)))
      .returning({ id: users.id })
    return claimed.length === 1
  }),
)

auth.post('/totp/backup', (req, res) =>
  secondFactor(req, res, async (user, code) => {
    const used = await db
      .delete(backupCodes)
      .where(and(eq(backupCodes.codeHash, hashBackupCode(code)), eq(backupCodes.userId, user.id)))
      .returning()
    return used.length === 1
  }),
)

auth.post('/totp/setup', async (req, res) => {
  const { user } = await requireSession(req)
  const secret = randomBytes(20)
  const codes = Array.from({ length: 10 }, () => randomBytes(8).toString('hex'))
  await db.batch([
    db.update(users).set({ totpSecret: encryptSecret(secret), totpLastStep: 0 }).where(eq(users.id, user.id)),
    db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
    db.insert(backupCodes).values(codes.map((code) => ({ codeHash: hashBackupCode(code), userId: user.id }))),
  ])
  res.json({ secret: base32(secret), backupCodes: codes })
})

auth.post('/logout', async (req, res) => {
  await destroySession(req)
  clearSessionCookie(res)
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
    .where(and(
      eq(sessions.userId, user.id),
      eq(sessions.pendingTotp, false),
      gt(sessions.expiresAt, Date.now()),
    ))
    .orderBy(asc(sessions.createdAt))
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { session, user } = await requireSession(req)
  const id = field(req, 'sessionId')
  // Scoped to the caller: another user's session id has no effect.
  await db.delete(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, user.id)))
  if (id === session.id) clearSessionCookie(res)
  res.json({})
})

auth.post('/password-reset/request', async (req, res) => {
  attempt(`reset-ip:${req.ip}`, 20)
  const email = normalizeEmail(field(req, 'email'))
  const [user] = email ? await db.select().from(users).where(eq(users.email, email)) : []
  // The response is the same whether or not the account exists or was throttled.
  if (user && allow(`reset:${user.id}`, 3)) {
    const token = randomToken()
    await db.insert(resetTokens).values({
      tokenHash: sha256(token),
      userId: user.id,
      expiresAt: Date.now() + RESET_TTL,
    })
    try {
      sendMail({
        to: user.email,
        subject: 'Reset your password',
        text: `Reset your password (valid for 30 minutes): ${config.appUrl}/reset-password?token=${token}`,
      })
    } catch (err) {
      // An error response here would reveal that the account exists.
      console.error('Could not send password reset email', err)
    }
  }
  res.json({})
})

auth.post('/password-reset/confirm', async (req, res) => {
  attempt(`reset-confirm:${req.ip}`, 20)
  const password = field(req, 'password')
  if (!validPassword(password)) throw new HttpError(400, 'Password must be 8 to 200 characters')
  const tokenHash = sha256(field(req, 'token'))
  const valid = and(eq(resetTokens.tokenHash, tokenHash), gt(resetTokens.expiresAt, Date.now()))
  const [row] = await db.select().from(resetTokens).where(valid)
  if (!row) throw new HttpError(400, 'Invalid or expired token')

  const passwordHash = await hashPassword(password)
  // Atomic: change the password only if the token still exists, then drop all sessions and tokens.
  const stillValid = sql`exists (select 1 from reset_tokens where token_hash = ${tokenHash})`
  const [updated] = await db.batch([
    db.update(users).set({ passwordHash }).where(and(eq(users.id, row.userId), stillValid)).returning({ id: users.id }),
    db.delete(sessions).where(and(eq(sessions.userId, row.userId), stillValid)),
    db.delete(resetTokens).where(eq(resetTokens.userId, row.userId)),
  ])
  if (updated.length === 0) throw new HttpError(400, 'Invalid or expired token')
  res.json({})
})
