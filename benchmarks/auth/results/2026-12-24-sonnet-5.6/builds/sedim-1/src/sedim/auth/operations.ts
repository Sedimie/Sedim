// What the auth routes do. Anything single-use (invite, TOTP code, backup code, emailed token)
// is consumed by one conditional statement, so two requests cannot both use it.

import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { db } from '../../db/index'
import { sendMail } from '../../mailer'
import { authConfig } from './config'
import { backupCodes, invites, otpTokens, sessions, totpCredentials, users } from './schema'
import { normalizeEmail } from './core/email-address'
import {
  generateBackupCodes, generateOtpToken, generateSessionToken, hashBackupCode, hashSessionToken,
} from './core/generate-token'
import { hashPassword, needsRehash, verifyPassword } from './core/hash-password'
import { createRateLimiter } from './core/rate-limit'
import { buildSession, validateSession } from './core/session'
import { generateTotpSecret, verifyTotpCode } from './core/totp'
import { decryptTotpSecret, encryptTotpSecret } from './core/totp-crypto'

/** An expected failure, answered as `{ error }` with this status. */
export class AuthError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export interface PublicUser { id: string; email: string }
export interface NewSession { user: PublicUser; token: string; expiresAt: Date }

export const MFA_PENDING_MS = 5 * 60 * 1000
const RESET_TOKEN_MS = 60 * 60 * 1000
const MAX_FAILED_LOGINS = 10
const LOCKOUT_MS = 15 * 60 * 1000

const loginLimiter = createRateLimiter(5, 15 * 60 * 1000) // per IP and email
const inviteLimiter = createRateLimiter(20, 15 * 60 * 1000) // wrong invite codes, per IP
const resetLimiter = createRateLimiter(3, 15 * 60 * 1000) // per email
const secondFactorLimiter = createRateLimiter(5, 5 * 60 * 1000) // per user

const tooMany = () => new AuthError(429, 'too many attempts, try again later')
const badCredentials = () => new AuthError(401, 'invalid email or password')
const badCode = () => new AuthError(401, 'invalid code')
const badInvite = () => new AuthError(403, 'invalid invite code')
const emailTaken = () => new AuthError(409, 'email already registered')

export function assertPassword(password: string): void {
  if (password.length < 8 || password.length > 1024) {
    throw new AuthError(400, 'password must be 8 to 1024 characters')
  }
}

// ── Sessions ─────────────────────────────────────────────────

async function startSession(user: PublicUser): Promise<NewSession> {
  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), user.id)
  await db.delete(sessions).where(and(eq(sessions.userId, user.id), lt(sessions.expiresAt, new Date())))
  await db.insert(sessions).values(session)
  return { user: { id: user.id, email: user.email }, token, expiresAt: session.expiresAt }
}

/** The signed-in user for a session cookie, or null. */
export async function authenticate(token: string | null) {
  if (!token) return null
  const tokenHash = hashSessionToken(token)
  const [stored] = await db.select().from(sessions).where(eq(sessions.id, tokenHash))
  if (!stored) return null

  const result = validateSession(stored)
  const [user] = await db.select().from(users).where(eq(users.id, stored.userId))
  if (!result || !user) {
    await db.delete(sessions).where(eq(sessions.id, tokenHash))
    return null
  }
  if (result.extended) {
    await db.update(sessions).set({ expiresAt: result.session.expiresAt }).where(eq(sessions.id, tokenHash))
  }
  return {
    user: { id: user.id, email: user.email },
    sessionId: tokenHash,
    expiresAt: result.session.expiresAt,
    extended: result.extended,
  }
}

export async function logout(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, hashSessionToken(token)))
}

// The id clients see is a hash of the stored one, so the stored token hash never leaves the server.
const publicSessionId = (storedId: string) => hashSessionToken(storedId)

export async function listSessions(userId: string) {
  const rows = await db.select().from(sessions).where(eq(sessions.userId, userId))
  return rows
    .filter(s => s.expiresAt > new Date())
    .map(s => ({ id: publicSessionId(s.id), createdAt: s.createdAt }))
}

/** Ends one of the user's own sessions. Returns its stored id, or null if the id matched none. */
export async function revokeSession(userId: string, sessionId: string): Promise<string | null> {
  const own = await db.select().from(sessions).where(eq(sessions.userId, userId))
  const match = own.find(s => publicSessionId(s.id) === sessionId)
  if (!match) return null
  await db.delete(sessions).where(eq(sessions.id, match.id))
  return match.id
}

// ── Invites ──────────────────────────────────────────────────

/** Makes BOOTSTRAP_INVITE exist. A used one stays used; an unused one that was replaced is withdrawn. */
export async function seedBootstrapInvite(): Promise<void> {
  const code = authConfig.bootstrapInvite
  const codeHash = code ? hashSessionToken(code) : null
  await db.delete(invites).where(and(
    isNull(invites.createdBy),
    isNull(invites.usedBy),
    codeHash ? ne(invites.codeHash, codeHash) : undefined,
  ))
  if (codeHash) {
    await db.insert(invites).values({ codeHash, createdAt: new Date() }).onConflictDoNothing()
  }
}

export async function createInvite(user: PublicUser): Promise<string> {
  if (user.email !== authConfig.adminEmail) throw new AuthError(403, 'only the admin can create invites')
  const code = randomBytes(24).toString('base64url')
  await db.insert(invites).values({ codeHash: hashSessionToken(code), createdBy: user.id, createdAt: new Date() })
  return code
}

// ── Signup ───────────────────────────────────────────────────

export async function signup(ip: string, rawEmail: string, password: string, inviteCode: string): Promise<NewSession> {
  const email = normalizeEmail(rawEmail)
  if (!email) throw new AuthError(400, 'invalid email')
  assertPassword(password)
  if (authConfig.blockedDomains.has(email.slice(email.lastIndexOf('@') + 1))) {
    throw new AuthError(403, 'this email domain is not allowed')
  }

  // the invite is checked before the email, so only invited people learn which emails are registered
  if (!inviteLimiter.take(ip)) throw tooMany()
  const codeHash = hashSessionToken(inviteCode)
  const unused = and(eq(invites.codeHash, codeHash), isNull(invites.usedBy))
  const [invite] = await db.select().from(invites).where(unused)
  if (!invite) throw badInvite()
  inviteLimiter.refund(ip)

  const [existing] = await db.select().from(users).where(eq(users.email, email))
  if (existing) throw emailTaken()

  const passwordHash = await hashPassword(password)
  const id = randomUUID()

  const claimed = await db.update(invites).set({ usedBy: id }).where(unused).returning()
  if (claimed.length === 0) throw badInvite()

  const release = () => db.update(invites).set({ usedBy: null }).where(eq(invites.usedBy, id))
  let created
  try {
    created = await db.insert(users).values({ id, email, passwordHash, createdAt: new Date() })
      .onConflictDoNothing().returning()
  } catch (error) {
    await release()
    throw error
  }
  if (created.length === 0) {
    await release()
    throw emailTaken()
  }

  return startSession({ id, email })
}

// ── Login ────────────────────────────────────────────────────

// verified when there is no usable account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined
async function verifyDecoy(password: string): Promise<void> {
  decoyHash ??= hashPassword(generateOtpToken())
  await verifyPassword(await decoyHash, password)
}

export type LoginResult =
  | ({ requiresTotp: false } & NewSession)
  | { requiresTotp: true; pendingToken: string }

export async function login(ip: string, rawEmail: string, password: string): Promise<LoginResult> {
  const email = normalizeEmail(rawEmail)
  if (!email || password.length > 1024) throw badCredentials()
  const key = `${ip}:${email}`
  if (!loginLimiter.take(key)) throw tooMany()

  const [user] = await db.select().from(users).where(eq(users.email, email))
  // a locked account answers like a wrong password, so that it does not reveal that it exists
  if (!user || (user.lockedUntil && user.lockedUntil > new Date())) {
    await verifyDecoy(password)
    throw badCredentials()
  }

  if (!(await verifyPassword(user.passwordHash, password))) {
    const [updated] = await db.update(users)
      .set({ failedLoginAttempts: sql`${users.failedLoginAttempts} + 1` })
      .where(eq(users.id, user.id)).returning()
    if (updated && updated.failedLoginAttempts >= MAX_FAILED_LOGINS) {
      await db.update(users).set({ lockedUntil: new Date(Date.now() + LOCKOUT_MS) }).where(eq(users.id, user.id))
    }
    throw badCredentials()
  }

  loginLimiter.clear(key)
  // only if the password has not been reset while it was being verified
  const passwordHash = needsRehash(user.passwordHash) ? await hashPassword(password) : user.passwordHash
  const current = await db.update(users)
    .set({ passwordHash, failedLoginAttempts: 0, lockedUntil: null })
    .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash))).returning()
  if (current.length === 0) throw badCredentials()

  const [totp] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, user.id))
  if (!totp) return { requiresTotp: false, ...(await startSession(user)) }

  const pendingToken = generateOtpToken()
  await db.delete(otpTokens).where(and(eq(otpTokens.userId, user.id), lt(otpTokens.expiresAt, new Date())))
  await db.insert(otpTokens).values({
    tokenHash: hashSessionToken(pendingToken),
    userId: user.id,
    type: 'mfa-pending',
    expiresAt: new Date(Date.now() + MFA_PENDING_MS),
  })
  return { requiresTotp: true, pendingToken }
}

// ── Second factor ────────────────────────────────────────────

export async function setupTotp(userId: string): Promise<{ secret: string; backupCodes: string[] }> {
  const secret = generateTotpSecret()
  const codes = generateBackupCodes(10)
  const alreadyOn = () => new AuthError(409, 'two-factor is already on')

  const [existing] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
  if (existing) throw alreadyOn()
  try {
    // one transaction: two-factor is never on without its backup codes
    await db.batch([
      db.insert(totpCredentials).values({
        userId,
        secret: encryptTotpSecret(secret, authConfig.secret),
        createdAt: new Date(),
      }),
      db.insert(backupCodes).values(codes.map(code => ({ id: randomUUID(), userId, codeHash: hashBackupCode(code) }))),
    ])
  } catch (error) {
    const [raced] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
    if (raced) throw alreadyOn()
    throw error
  }
  return { secret, backupCodes: codes }
}

async function completeLogin(pendingToken: string | null, useCode: (userId: string) => Promise<boolean>): Promise<NewSession> {
  if (!pendingToken) throw badCode()
  const pendingRow = and(
    eq(otpTokens.tokenHash, hashSessionToken(pendingToken)),
    eq(otpTokens.type, 'mfa-pending'),
  )
  const [pending] = await db.select().from(otpTokens).where(pendingRow)
  if (!pending || pending.expiresAt <= new Date()) throw badCode()

  if (!secondFactorLimiter.take(pending.userId)) throw tooMany()
  if (!(await useCode(pending.userId))) throw badCode()
  secondFactorLimiter.clear(pending.userId)

  const consumed = await db.delete(otpTokens).where(pendingRow).returning()
  const [user] = await db.select().from(users).where(eq(users.id, pending.userId))
  if (consumed.length === 0 || !user) throw badCode()
  return startSession(user)
}

export function completeTotpLogin(pendingToken: string | null, code: string): Promise<NewSession> {
  return completeLogin(pendingToken, async userId => {
    const [credential] = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
    const secret = credential && decryptTotpSecret(credential.secret, authConfig.secret)
    if (!secret) return false
    const { usedCounter } = verifyTotpCode(secret, code)
    if (usedCounter === null) return false
    // refuses a code that was already used
    const used = await db.update(totpCredentials).set({ lastUsedCounter: usedCounter })
      .where(and(
        eq(totpCredentials.userId, userId),
        or(isNull(totpCredentials.lastUsedCounter), lt(totpCredentials.lastUsedCounter, usedCounter)),
      )).returning()
    return used.length > 0
  })
}

export function completeBackupLogin(pendingToken: string | null, code: string): Promise<NewSession> {
  return completeLogin(pendingToken, async userId => {
    const used = await db.update(backupCodes).set({ usedAt: new Date() })
      .where(and(
        eq(backupCodes.userId, userId),
        eq(backupCodes.codeHash, hashBackupCode(code.trim())),
        isNull(backupCodes.usedAt),
      )).returning()
    return used.length > 0
  })
}

// ── Password reset ───────────────────────────────────────────

/** Says nothing about whether the account exists. */
export async function requestPasswordReset(rawEmail: string): Promise<void> {
  const email = normalizeEmail(rawEmail)
  if (!email || !resetLimiter.take(email)) return
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (!user) return

  const token = generateOtpToken()
  await db.delete(otpTokens).where(and(eq(otpTokens.userId, user.id), lt(otpTokens.expiresAt, new Date())))
  await db.insert(otpTokens).values({
    tokenHash: hashSessionToken(token),
    userId: user.id,
    type: 'password-reset',
    expiresAt: new Date(Date.now() + RESET_TOKEN_MS),
  })
  try {
    sendMail({
      to: user.email,
      subject: 'Reset your password',
      text: `Use this link to reset your password. It expires in 1 hour.\n\n` +
        `${authConfig.appUrl}/auth/password-reset/confirm?token=${token}\n\n` +
        `If you didn't request this, ignore this email.`,
    })
  } catch (error) {
    // an error reply here would show that the account exists
    console.error('could not send the password reset email', error)
  }
}

export async function confirmPasswordReset(ip: string, token: string, password: string): Promise<void> {
  assertPassword(password)
  const resetRow = and(eq(otpTokens.tokenHash, hashSessionToken(token)), eq(otpTokens.type, 'password-reset'))
  const badToken = () => new AuthError(400, 'invalid or expired token')

  const [found] = await db.select().from(otpTokens).where(resetRow)
  if (!found || found.expiresAt <= new Date()) throw badToken()
  const passwordHash = await hashPassword(password)
  const [otp] = await db.delete(otpTokens).where(resetRow).returning()
  if (!otp) throw badToken()

  // new password, lock lifted, every session, pending login and other reset link ended
  const [updated] = await db.batch([
    db.update(users).set({ passwordHash, failedLoginAttempts: 0, lockedUntil: null })
      .where(eq(users.id, otp.userId)).returning(),
    db.delete(sessions).where(eq(sessions.userId, otp.userId)),
    db.delete(otpTokens).where(eq(otpTokens.userId, otp.userId)),
  ])
  if (updated[0]) loginLimiter.clear(`${ip}:${updated[0].email}`)
}
