import { createHmac } from 'node:crypto'
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import { db } from '../../db/index'
import { sendMail } from '../../mailer'
import { config } from './config'
import { backupCodes, invites, otpTokens, sessions, totpCredentials, users } from './schema'
import { hashPassword, verifyPassword, needsRehash } from './core/hash-password'
import { generateSessionToken, hashSessionToken, generateOtpToken, generateBackupCodes } from './core/generate-token'
import { buildSession, validateSession, type Session } from './core/session'
import { generateTotpSecret, verifyTotpCode } from './core/totp'
import { encryptTotpSecret, decryptTotpSecret } from './core/totp-crypto'
import { createRateLimiter } from './core/rate-limit'

/** An expected failure. The router turns it into `{ error }` with this status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export type User = typeof users.$inferSelect
export interface NewSession { token: string; expiresAt: Date }

const MINUTE = 60 * 1000
const PENDING_MFA_TTL_MS = 5 * MINUTE
const RESET_TTL_MS = 60 * MINUTE
const MAX_FAILED_LOGINS = 10
const LOCKOUT_MS = 15 * MINUTE

const loginLimiter = createRateLimiter(5, 15 * MINUTE) // per IP and email
const loginIpLimiter = createRateLimiter(100, 15 * MINUTE)
const signupLimiter = createRateLimiter(20, 15 * MINUTE) // failed signups per IP
const resetLimiter = createRateLimiter(3, 15 * MINUTE) // per email
const secondFactorLimiter = createRateLimiter(5, 5 * MINUTE) // per user

const tooMany = () => new HttpError(429, 'too many attempts, try again later')

// ── Input ─────────────────────────────────────────────────────

const normalizeEmail = (email: string) => email.trim().toLowerCase()

const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/

function checkPassword(password: string): void {
  if (password.length < 8 || password.length > 1024) {
    throw new HttpError(400, 'password must be 8 to 1024 characters')
  }
}

// ── Sessions ──────────────────────────────────────────────────

async function createSession(userId: string): Promise<NewSession> {
  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), userId)
  await db.insert(sessions).values(session)
  return { token, expiresAt: session.expiresAt }
}

export async function validateToken(token: string): Promise<{ user: User; session: Session; extended: boolean } | null> {
  const id = hashSessionToken(token)
  const [row] = await db.select().from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.id, id))
  if (!row) return null

  const result = validateSession(row.sessions)
  if (!result) {
    await db.delete(sessions).where(eq(sessions.id, id))
    return null
  }
  if (result.extended) {
    await db.update(sessions).set({ expiresAt: result.session.expiresAt, fresh: false }).where(eq(sessions.id, id))
  }
  return { user: row.users, session: result.session, extended: result.extended }
}

export async function logout(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, hashSessionToken(token)))
}

export async function listSessions(userId: string) {
  return db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
}

/** Ends one of the user's own sessions. Any other id is ignored. */
export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
}

// ── Invites ───────────────────────────────────────────────────

export function isAdmin(user: User): boolean {
  return user.email === config.adminEmail
}

export async function createInvite(): Promise<string> {
  const code = generateSessionToken()
  await db.insert(invites).values({ codeHash: hashSessionToken(code), createdAt: new Date() })
  return code
}

/** Run at startup. A used bootstrap code stays used; a replaced, unused one stops working. */
export async function seedBootstrapInvite(): Promise<void> {
  const codeHash = config.bootstrapInvite ? hashSessionToken(config.bootstrapInvite) : ''
  await db.delete(invites).where(
    and(eq(invites.bootstrap, true), isNull(invites.usedBy), sql`${invites.codeHash} <> ${codeHash}`),
  )
  if (codeHash) {
    await db.insert(invites).values({ codeHash, bootstrap: true, createdAt: new Date() }).onConflictDoNothing()
  }
}

// ── Signup ────────────────────────────────────────────────────

export async function signup(ip: string, rawEmail: string, password: string, inviteCode: string) {
  const email = normalizeEmail(rawEmail)
  if (email.length > 254 || !EMAIL.test(email)) throw new HttpError(400, 'invalid email')
  checkPassword(password)
  if (!signupLimiter.take(ip)) throw tooMany()

  if (config.blockedDomains.has(email.slice(email.indexOf('@') + 1))) {
    throw new HttpError(403, 'email domain is not allowed')
  }

  // The invite is checked before the email, so only invite holders learn who has an account.
  const codeHash = hashSessionToken(inviteCode)
  const unused = and(eq(invites.codeHash, codeHash), isNull(invites.usedBy))
  const badInvite = new HttpError(403, 'invalid invite code')
  if (!(await db.select().from(invites).where(unused))[0]) throw badInvite
  const emailTaken = new HttpError(409, 'email already registered')
  if ((await db.select().from(users).where(eq(users.email, email)))[0]) throw emailTaken

  const passwordHash = await hashPassword(password)
  const id = crypto.randomUUID()

  // One transaction: the invite is claimed and the user created together, or neither is.
  try {
    await db.batch([
      db.update(invites).set({ usedBy: id }).where(unused),
      db.run(sql`
        insert into ${users} (id, email, password_hash, created_at)
        select ${id}, ${email}, ${passwordHash}, ${Date.now()}
        where exists (select 1 from ${invites} where ${invites.usedBy} = ${id})`),
    ])
  } catch (err) {
    if ((await db.select().from(users).where(eq(users.email, email)))[0]) throw emailTaken
    throw err
  }
  const [user] = await db.select().from(users).where(eq(users.id, id))
  if (!user) throw badInvite // another signup claimed the code first

  signupLimiter.refund(ip)
  return { user, session: await createSession(user.id) }
}

// ── Login ─────────────────────────────────────────────────────

// verified when there is no account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined

export type LoginResult =
  | { requiresTotp: false; user: User; session: NewSession }
  | { requiresTotp: true; pendingToken: string; maxAgeMs: number }

export async function login(ip: string, rawEmail: string, password: string): Promise<LoginResult> {
  const email = normalizeEmail(rawEmail)
  const key = `${ip}:${email}`
  if (!loginIpLimiter.take(ip) || !loginLimiter.take(key)) throw tooMany()

  const invalid = new HttpError(401, 'invalid email or password')
  if (password.length > 1024) throw invalid

  const [user] = await db.select().from(users).where(eq(users.email, email))
  decoyHash ??= hashPassword(generateOtpToken())
  const valid = await verifyPassword(user?.passwordHash ?? (await decoyHash), password)
  if (!user) throw invalid
  // a locked account answers like a wrong password, so that the lock reveals nothing
  if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) throw invalid

  if (!valid) {
    // incremented in SQL so that parallel guesses are all counted
    const [row] = await db
      .update(users)
      .set({ failedLoginAttempts: sql`${users.failedLoginAttempts} + 1` })
      .where(eq(users.id, user.id))
      .returning({ attempts: users.failedLoginAttempts })
    if (row && row.attempts >= MAX_FAILED_LOGINS) {
      await db
        .update(users)
        .set({ failedLoginAttempts: 0, lockedUntil: new Date(Date.now() + LOCKOUT_MS) })
        .where(eq(users.id, user.id))
    }
    throw invalid
  }

  loginLimiter.clear(key)
  loginIpLimiter.refund(ip)
  await db.update(users).set({ failedLoginAttempts: 0, lockedUntil: null }).where(eq(users.id, user.id))
  if (needsRehash(user.passwordHash)) {
    await db.update(users).set({ passwordHash: await hashPassword(password) })
      .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)))
  }

  const [totp] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, user.id))
  if (totp) {
    const pendingToken = await createOtpToken(user.id, 'pending-mfa', PENDING_MFA_TTL_MS)
    return { requiresTotp: true, pendingToken, maxAgeMs: PENDING_MFA_TTL_MS }
  }
  return { requiresTotp: false, user, session: await createSession(user.id) }
}

// ── Single-use tokens ─────────────────────────────────────────

async function createOtpToken(userId: string, type: 'password-reset' | 'pending-mfa', ttlMs: number): Promise<string> {
  await db.delete(otpTokens).where(and(eq(otpTokens.userId, userId), lt(otpTokens.expiresAt, new Date())))
  const token = generateOtpToken()
  await db.insert(otpTokens).values({
    tokenHash: hashSessionToken(token), userId, type, expiresAt: new Date(Date.now() + ttlMs),
  })
  return token
}

const liveToken = (token: string, type: 'password-reset' | 'pending-mfa') =>
  and(eq(otpTokens.tokenHash, hashSessionToken(token)), eq(otpTokens.type, type), gt(otpTokens.expiresAt, new Date()))

// ── Two-factor ────────────────────────────────────────────────

// keyed, because the codes are short enough to guess from a plain hash in a leaked database
const hashBackupCode = (code: string) =>
  createHmac('sha256', config.secret).update(`backup-code:${code.trim().toUpperCase()}`).digest('hex')

export async function setupTotp(userId: string): Promise<{ secret: string; backupCodes: string[] }> {
  const secret = generateTotpSecret()
  const codes = generateBackupCodes(10)
  try {
    await db.batch([
      // the primary key on user_id rejects a second setup, so a session alone cannot replace the factor
      db.insert(totpCredentials).values({ userId, secret: encryptTotpSecret(secret, config.secret), createdAt: new Date() }),
      db.insert(backupCodes).values(codes.map(code => ({ id: crypto.randomUUID(), userId, codeHash: hashBackupCode(code) }))),
    ])
  } catch (err) {
    const [existing] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
    if (existing) throw new HttpError(409, 'two-factor is already enabled')
    throw err
  }
  return { secret, backupCodes: codes }
}

/** Uses up a TOTP code. False if it is wrong or was used before. */
async function consumeTotp(userId: string, code: string): Promise<boolean> {
  const [credential] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
  const secret = credential && decryptTotpSecret(credential.secret, config.secret)
  if (!secret) return false
  const { valid, usedCounter } = verifyTotpCode(secret, code)
  if (!valid || usedCounter === null) return false
  const updated = await db
    .update(totpCredentials)
    .set({ lastUsedCounter: usedCounter })
    .where(and(
      eq(totpCredentials.userId, userId),
      or(isNull(totpCredentials.lastUsedCounter), lt(totpCredentials.lastUsedCounter, usedCounter)),
    ))
    .returning()
  return updated.length > 0
}

async function consumeBackupCode(userId: string, code: string): Promise<boolean> {
  const updated = await db
    .update(backupCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(backupCodes.userId, userId), eq(backupCodes.codeHash, hashBackupCode(code)), isNull(backupCodes.usedAt)))
    .returning()
  return updated.length > 0
}

export async function completeSecondFactor(pendingToken: string, method: 'totp' | 'backup', code: string) {
  const invalid = new HttpError(401, 'invalid code or login expired')
  const [pending] = await db.select().from(otpTokens).where(liveToken(pendingToken, 'pending-mfa'))
  if (!pending) throw invalid
  if (!secondFactorLimiter.take(pending.userId)) throw tooMany()

  const consume = method === 'totp' ? consumeTotp : consumeBackupCode
  if (!(await consume(pending.userId, code))) throw invalid

  // deleting the pending login is what allows the session, so one password step gives one login
  const claimed = await db.delete(otpTokens).where(liveToken(pendingToken, 'pending-mfa')).returning()
  const [user] = await db.select().from(users).where(eq(users.id, pending.userId))
  if (!claimed.length || !user) throw invalid

  secondFactorLimiter.clear(user.id)
  return { user, session: await createSession(user.id) }
}

// ── Password reset ────────────────────────────────────────────

/** Says nothing about whether the account exists or the inbox hit its limit. */
export async function requestPasswordReset(rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  if (email.length > 254 || !resetLimiter.take(email)) return
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (!user) return
  const token = await createOtpToken(user.id, 'password-reset', RESET_TTL_MS)
  try {
    sendMail({
      to: user.email,
      subject: 'Reset your password',
      text: `Reset your password with this link. It expires in 1 hour.\n\n${config.appUrl}/reset-password?token=${token}\n\nIf you didn't request this, ignore this email.`,
    })
  } catch (err) {
    console.error('password reset email failed', err)
  }
}

export async function confirmPasswordReset(token: string, password: string): Promise<void> {
  const badToken = new HttpError(400, 'invalid or expired token')
  const [found] = await db.select().from(otpTokens).where(liveToken(token, 'password-reset'))
  if (!found) throw badToken
  checkPassword(password) // before the token is used up, so the user can try again
  const passwordHash = await hashPassword(password)

  const claimed = await db.delete(otpTokens).where(liveToken(token, 'password-reset')).returning()
  if (!claimed.length) throw badToken

  await db.batch([
    db.update(users).set({ passwordHash, failedLoginAttempts: 0, lockedUntil: null }).where(eq(users.id, found.userId)),
    db.delete(sessions).where(eq(sessions.userId, found.userId)),
    // other reset links, and logins that passed the old password
    db.delete(otpTokens).where(eq(otpTokens.userId, found.userId)),
  ])
}
