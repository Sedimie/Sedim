import { hashPassword, verifyPassword, needsRehash } from '../../core/hash-password'
import { generateSessionToken, hashSessionToken, generateOtpToken, hashBackupCode, generateBackupCodes } from '../../core/generate-token'
import { buildSession, validateSession } from '../../core/session'
import { generateTotpSecret, verifyTotpCode } from '../../core/totp'
import { encryptTotpSecret, decryptTotpSecret } from '../../core/totp-crypto'
import { createRateLimiter } from '../../core/rate-limit'
import type { DatabaseAdapter, User } from '../types'
import type { Session } from '../../core/session'

// ── Result types ──────────────────────────────────────────────

export type AuthError =
  | 'invalid-credentials'
  | 'invalid-email'
  | 'invalid-password'
  | 'email-taken'
  | 'email-domain-blocked'
  | 'invite-invalid'
  | 'token-invalid'
  | 'totp-invalid'
  | 'totp-already-enabled'
  | 'backup-code-invalid'
  | 'rate-limited'

export type AuthResult<T> = { ok: true; data: T } | { ok: false; error: AuthError }

export interface NewSession {
  user: User
  token: string
  session: Session
}

const fail = (error: AuthError) => ({ ok: false, error }) as const

// ── Limits (in memory: per process, reset on restart) ─────────

const MINUTE = 60 * 1000
const loginLimiter = createRateLimiter({ maxAttempts: 5 })
const signupLimiter = createRateLimiter({ maxAttempts: 5 })
const resetLimiter = createRateLimiter({ maxAttempts: 3 })
const secondFactorLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 5 * MINUTE, blockMs: 5 * MINUTE })

const MAX_FAILED_ATTEMPTS = 10
const LOCKOUT_DURATION_MS = 15 * MINUTE
const RESET_TTL_MS = 60 * MINUTE
export const PENDING_MFA_TTL_MS = 5 * MINUTE

// ── Input rules ───────────────────────────────────────────────

/** True if every value is a non-empty string. Request bodies are untrusted, so check before use. */
export function isText(...values: unknown[]): boolean {
  return values.every(v => typeof v === 'string' && v !== '')
}

// one address must be one account, however it is typed
export const normalizeEmail = (email: string) => email.trim().toLowerCase()

// ASCII domains only (international ones in punycode), so the blocklist cannot be spelled around
const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/
const isEmail = (email: string) => email.length <= 254 && EMAIL_PATTERN.test(email)
const isNewPassword = (password: string) => password.length >= 8 && password.length <= 1024

// ── Sessions ──────────────────────────────────────────────────

async function startSession(db: DatabaseAdapter, user: User): Promise<NewSession> {
  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), user.id)
  await db.createSession(session)
  return { user, token, session }
}

export async function logout(db: DatabaseAdapter, tokenHash: string): Promise<void> {
  await db.deleteSession(tokenHash)
}

export async function validateRequest(
  db: DatabaseAdapter,
  rawToken: string | null,
): Promise<{ user: User; session: Session } | null> {
  if (!rawToken) return null

  const tokenHash = hashSessionToken(rawToken)
  const stored = await db.findSession(tokenHash)
  if (!stored) return null

  const result = validateSession(stored)
  if (!result) {
    await db.deleteSession(tokenHash)
    return null
  }

  if (result.extended) await db.updateSessionExpiry(tokenHash, result.session.expiresAt)

  const user = await db.findUserById(result.session.userId)
  if (!user) {
    await db.deleteSession(tokenHash)
    return null
  }

  return { user, session: result.session }
}

/** The user's live sessions. The id is the token hash, which cannot be used as a cookie. */
export async function listUserSessions(db: DatabaseAdapter, userId: string) {
  const sessions = await db.findAllUserSessions(userId)
  return sessions
    .filter(s => s.expiresAt.getTime() > Date.now())
    .map(s => ({ id: s.id, createdAt: s.createdAt }))
}

/** Ends one of the user's own sessions. Any other id is ignored. */
export async function revokeSession(db: DatabaseAdapter, userId: string, sessionId: string): Promise<void> {
  const own = await db.findAllUserSessions(userId)
  if (own.some(s => s.id === sessionId)) await db.deleteSessionById(sessionId)
}

// ── Invites and signup ────────────────────────────────────────

export async function createInvite(db: DatabaseAdapter, code = generateOtpToken()): Promise<string> {
  await db.createInvite(hashSessionToken(code))
  return code
}

export async function signupWithPassword(
  db: DatabaseAdapter,
  ip: string,
  input: { email: string; password: string; inviteCode: string },
  blockedDomains: ReadonlySet<string>,
): Promise<AuthResult<NewSession>> {
  const email = normalizeEmail(input.email)
  if (!isEmail(email)) return fail('invalid-email')
  if (!isNewPassword(input.password)) return fail('invalid-password')
  if (blockedDomains.has(email.slice(email.lastIndexOf('@') + 1))) return fail('email-domain-blocked')

  const key = `signup:${ip}:${email}`
  if (!signupLimiter.check(key).allowed) return fail('rate-limited')

  // the invite comes before the email lookup, so only invited people learn which emails exist
  const codeHash = hashSessionToken(input.inviteCode)
  if (!(await db.findUnusedInvite(codeHash))) return fail('invite-invalid')

  if (await db.findUserByEmail(email)) {
    signupLimiter.hit(key)
    return fail('email-taken')
  }

  const passwordHash = await hashPassword(input.password)
  if (!(await db.claimInvite(codeHash, email))) return fail('invite-invalid')

  let user: User
  try {
    user = await db.createUser({ email, passwordHash })
  } catch (error) {
    await db.releaseInvite(codeHash, email)
    // another signup with this email got there first
    if (await db.findUserByEmail(email)) return fail('email-taken')
    throw error
  }

  signupLimiter.clear(key)
  return { ok: true, data: await startSession(db, user) }
}

// ── Login ─────────────────────────────────────────────────────

// verified when there is no account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined

/** True if the password was changed after `user` was read, e.g. by a reset during this login. */
async function passwordChanged(db: DatabaseAdapter, user: User): Promise<boolean> {
  return (await db.findUserById(user.id))?.passwordHash !== user.passwordHash
}

export async function loginWithPassword(
  db: DatabaseAdapter,
  ip: string,
  email: string,
  password: string,
): Promise<AuthResult<(NewSession & { needsTotp: false }) | { needsTotp: true; pendingToken: string }>> {
  email = normalizeEmail(email)
  const key = `login:${ip}:${email}`
  if (!loginLimiter.check(key).allowed) return fail('rate-limited')
  // counted before the first await, so parallel guesses cannot all slip under the limit
  loginLimiter.hit(key)

  let user = await db.findUserByEmail(email)
  if (!user?.passwordHash) {
    decoyHash ??= hashPassword(generateOtpToken())
    await verifyPassword(await decoyHash, password)
    return fail('invalid-credentials')
  }

  const locked = user.lockedAt !== null && user.lockedAt.getTime() > Date.now()
  const valid = await verifyPassword(user.passwordHash, password)
  // a locked account answers like a wrong password, so the lock does not reveal that it exists
  if (locked) return fail('invalid-credentials')
  if (!valid) {
    await db.recordFailedLogin(user.id, MAX_FAILED_ATTEMPTS, LOCKOUT_DURATION_MS)
    return fail('invalid-credentials')
  }

  loginLimiter.clear(key)
  if (await passwordChanged(db, user)) return fail('invalid-credentials')
  if (user.failedLoginAttempts > 0 || user.lockedAt !== null) {
    await db.updateUser(user.id, { failedLoginAttempts: 0, lockedAt: null })
  }
  if (needsRehash(user.passwordHash)) {
    user = await db.updateUser(user.id, { passwordHash: await hashPassword(password) })
  }

  if (await db.findTotpCredential(user.id)) {
    const pendingToken = generateOtpToken()
    await db.deleteExpiredOtpTokens(user.id)
    await db.createOtpToken({
      userId: user.id,
      tokenHash: hashSessionToken(pendingToken),
      type: 'mfa-pending',
      expiresAt: new Date(Date.now() + PENDING_MFA_TTL_MS),
    })
    return { ok: true, data: { needsTotp: true, pendingToken } }
  }

  const started = await startSession(db, user)
  if (await passwordChanged(db, user)) {
    await db.deleteSession(started.session.id)
    return fail('invalid-credentials')
  }
  return { ok: true, data: { ...started, needsTotp: false } }
}

// ── Second factor ─────────────────────────────────────────────

export async function setupTotp(
  db: DatabaseAdapter,
  userId: string,
  authSecret: string,
): Promise<AuthResult<{ secret: string; backupCodes: string[] }>> {
  if (await db.findTotpCredential(userId)) return fail('totp-already-enabled')

  const secret = generateTotpSecret()
  try {
    await db.createTotpCredential({ userId, secret: encryptTotpSecret(secret, authSecret), lastUsedCounter: null })
  } catch (error) {
    if (await db.findTotpCredential(userId)) return fail('totp-already-enabled')
    throw error
  }

  const backupCodes = generateBackupCodes(10)
  await db.deleteAllBackupCodes(userId)
  await db.createBackupCodes(backupCodes.map(code => ({ id: crypto.randomUUID(), userId, codeHash: hashBackupCode(code) })))

  return { ok: true, data: { secret, backupCodes } }
}

/** Finishes a login that passed the password step, once `proves` accepts the second factor. */
async function completeSecondFactor(
  db: DatabaseAdapter,
  pendingToken: string,
  error: AuthError,
  proves: (userId: string) => Promise<boolean>,
): Promise<AuthResult<NewSession>> {
  const pendingHash = hashSessionToken(pendingToken)
  const pending = await db.findOtpToken(pendingHash, 'mfa-pending')
  if (!pending || pending.expiresAt < new Date()) return fail(error)

  const key = `second-factor:${pending.userId}`
  if (!secondFactorLimiter.check(key).allowed) return fail('rate-limited')
  secondFactorLimiter.hit(key)

  if (!(await proves(pending.userId))) return fail(error)
  if (!(await db.consumeOtpToken(pendingHash, 'mfa-pending'))) return fail(error)
  secondFactorLimiter.clear(key)

  const user = await db.findUserById(pending.userId)
  if (!user) return fail(error)
  return { ok: true, data: await startSession(db, user) }
}

export function completeTotpLogin(db: DatabaseAdapter, authSecret: string, pendingToken: string, code: string) {
  return completeSecondFactor(db, pendingToken, 'totp-invalid', async userId => {
    const credential = await db.findTotpCredential(userId)
    const secret = credential && decryptTotpSecret(credential.secret, authSecret)
    if (!secret) return false
    const { valid, usedCounter } = verifyTotpCode(secret, code)
    // each code works once, even within the drift window
    return valid && usedCounter !== null && db.claimTotpCounter(userId, usedCounter)
  })
}

export function completeBackupCodeLogin(db: DatabaseAdapter, pendingToken: string, code: string) {
  return completeSecondFactor(db, pendingToken, 'backup-code-invalid', userId =>
    db.claimBackupCode(userId, hashBackupCode(code)),
  )
}

// ── Password reset ────────────────────────────────────────────

/** Null when there is nothing to send. Callers must answer the same either way. */
export async function createPasswordResetToken(
  db: DatabaseAdapter,
  email: string,
): Promise<{ email: string; token: string } | null> {
  email = normalizeEmail(email)
  const key = `reset:${email}`
  if (!resetLimiter.check(key).allowed) return null
  resetLimiter.hit(key)

  const user = await db.findUserByEmail(email)
  if (!user) return null

  await db.deleteExpiredOtpTokens(user.id)
  const token = generateOtpToken()
  await db.createOtpToken({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    type: 'password-reset',
    expiresAt: new Date(Date.now() + RESET_TTL_MS),
  })
  return { email: user.email, token }
}

export async function confirmPasswordReset(
  db: DatabaseAdapter,
  token: string,
  newPassword: string,
): Promise<AuthResult<null>> {
  // checked first, so a rejected password does not use up the link
  if (!isNewPassword(newPassword)) return fail('invalid-password')

  const otp = await db.consumeOtpToken(hashSessionToken(token), 'password-reset')
  if (!otp || otp.expiresAt < new Date()) return fail('token-invalid')

  await db.updateUser(otp.userId, {
    passwordHash: await hashPassword(newPassword),
    failedLoginAttempts: 0,
    lockedAt: null,
  })
  // end every session, half-finished login and other reset link
  await db.deleteAllUserSessions(otp.userId)
  await db.deleteAllUserOtpTokens(otp.userId)

  return { ok: true, data: null }
}
