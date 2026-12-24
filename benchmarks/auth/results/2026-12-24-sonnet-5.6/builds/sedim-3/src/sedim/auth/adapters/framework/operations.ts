import { domainToASCII } from 'node:url'
import { hashPassword, verifyPassword, needsRehash } from '../../core/hash-password'
import { generateSessionToken, hashSessionToken, generateOtpToken, hashBackupCode, generateBackupCodes } from '../../core/generate-token'
import { buildSession, validateSession, type Session } from '../../core/session'
import { generateTotpSecret, verifyTotpCode } from '../../core/totp'
import { encryptTotpSecret, decryptTotpSecret } from '../../core/totp-crypto'
import { createRateLimiter } from '../../core/rate-limit'
import type { User } from '../types'
import type { ResolvedAuthConfig } from './framework-config'

// Accounts are created in one place only: signupWithPassword, which needs an invite.

// ── Result types ──────────────────────────────────────────────

export type AuthError =
  | 'invalid-input'
  | 'invalid-invite'
  | 'blocked-domain'
  | 'email-taken'
  | 'invalid-credentials'
  | 'token-invalid'
  | 'totp-invalid'
  | 'totp-already-enabled'
  | 'backup-code-invalid'
  | 'rate-limited'

export type AuthResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: AuthError }

export type LoggedIn = { user: User; token: string; session: Session }

const fail = (error: AuthError) => ({ ok: false, error }) as const

// ── Limits ────────────────────────────────────────────────────
// In memory, so per process. Attempts are counted before any await, so that
// parallel requests cannot all slip under the limit.

const loginLimiter = createRateLimiter({ maxAttempts: 5 })
const inviteLimiter = createRateLimiter({ maxAttempts: 20 })
const resetLimiter = createRateLimiter({ maxAttempts: 3 })
const totpLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 5 * 60 * 1000, blockMs: 5 * 60 * 1000 })

const MAX_FAILED_ATTEMPTS = 10
const LOCKOUT_DURATION_MS = 15 * 60 * 1000

// ── Input ─────────────────────────────────────────────────────

/** True if every value is a non-empty string. Request bodies are untrusted, so check before use. */
export function isText(...values: unknown[]): boolean {
  return values.every(v => typeof v === 'string' && v !== '')
}

// one address must be one account, however it is typed
const normalizeEmail = (email: string) => email.trim().toLowerCase()

const EMAIL = /^[^\s@<>(),;:"\\\[\]]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/

/** Returns the address and its ASCII domain, or null if it is not an email address. */
function parseEmail(input: string): { email: string; domain: string } | null {
  const email = normalizeEmail(input)
  const at = email.lastIndexOf('@')
  if (at < 1 || email.length > 254) return null
  const domain = domainToASCII(email.slice(at + 1))
  const address = `${email.slice(0, at)}@${domain}`
  return EMAIL.test(address) ? { email: address, domain } : null
}

const isAcceptablePassword = (password: string) => password.length >= 8 && password.length <= 1024

// ── Sessions ──────────────────────────────────────────────────

async function startSession(c: ResolvedAuthConfig, user: User): Promise<LoggedIn> {
  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), user.id)
  await c.db.createSession(session)
  return { user, token, session }
}

export async function validateRequest(
  c: ResolvedAuthConfig,
  rawToken: string | null,
): Promise<{ user: User; session: Session } | null> {
  if (!rawToken) return null

  const tokenHash = hashSessionToken(rawToken)
  const stored = await c.db.findSession(tokenHash)
  if (!stored) return null

  const result = validateSession(stored)
  if (!result) {
    await c.db.deleteSession(tokenHash)
    return null
  }

  if (result.extended) {
    await c.db.updateSessionExpiry(tokenHash, result.session.expiresAt)
  }

  const user = await c.db.findUserById(result.session.userId)
  if (!user) {
    await c.db.deleteSession(tokenHash)
    return null
  }

  return { user, session: result.session }
}

export async function logout(c: ResolvedAuthConfig, rawToken: string): Promise<void> {
  await c.db.deleteSession(hashSessionToken(rawToken))
}

// Session.id is the hash of the token and never leaves the server.
// Clients get a second hash of it as the session's public id.
export async function listUserSessions(c: ResolvedAuthConfig, userId: string) {
  const sessions = await c.db.findAllUserSessions(userId)
  return sessions
    .filter(s => s.expiresAt > new Date())
    .map(s => ({ id: hashSessionToken(s.id), createdAt: s.createdAt }))
}

/** Ends one of the user's own sessions. Any other id is ignored. */
export async function revokeSession(c: ResolvedAuthConfig, userId: string, publicId: string): Promise<void> {
  const own = await c.db.findAllUserSessions(userId)
  const match = own.find(s => hashSessionToken(s.id) === publicId)
  if (match) await c.db.deleteSessionById(match.id)
}

// ── Invites ───────────────────────────────────────────────────

export async function createInvite(c: ResolvedAuthConfig, createdBy: string): Promise<string> {
  const code = generateOtpToken()
  await c.db.createInvite(hashSessionToken(code), createdBy)
  return code
}

/** Makes the bootstrap invite exist. Once used it stays used, across restarts. */
export async function ensureBootstrapInvite(c: Pick<ResolvedAuthConfig, 'db'>, code: string): Promise<void> {
  const codeHash = hashSessionToken(code)
  await c.db.deleteStaleBootstrapInvites(codeHash)
  await c.db.createInvite(codeHash, null)
}

// ── Signup ────────────────────────────────────────────────────

export async function signupWithPassword(
  c: ResolvedAuthConfig,
  ip: string,
  rawEmail: string,
  password: string,
  inviteCode: string,
): Promise<AuthResult<LoggedIn>> {
  const parsed = parseEmail(rawEmail)
  if (!parsed || !isAcceptablePassword(password)) return fail('invalid-input')
  const { email, domain } = parsed
  if (c.blockedDomains.has(domain)) return fail('blocked-domain')

  // the invite is checked first, so that only invited people learn which emails are taken
  if (!inviteLimiter.check(ip).allowed) return fail('rate-limited')
  const codeHash = hashSessionToken(inviteCode)
  if (!(await c.db.isInviteUnused(codeHash))) {
    inviteLimiter.hit(ip)
    return fail('invalid-invite')
  }
  if (await c.db.findUserByEmail(email)) return fail('email-taken')

  const passwordHash = await hashPassword(password)
  if (!(await c.db.claimInvite(codeHash))) return fail('invalid-invite')

  let user: User
  try {
    user = await c.db.createUser({ email, passwordHash })
  } catch (error) {
    await c.db.releaseInvite(codeHash)
    // another request took this email in the meantime
    if (await c.db.findUserByEmail(email)) return fail('email-taken')
    throw error
  }

  return { ok: true, data: await startSession(c, user) }
}

// ── Login ─────────────────────────────────────────────────────

// verified when there is no account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined

async function verifyDecoy(password: string): Promise<void> {
  decoyHash ??= hashPassword(generateOtpToken())
  await verifyPassword(await decoyHash, password)
}

export async function loginWithPassword(
  c: ResolvedAuthConfig,
  ip: string,
  rawEmail: string,
  password: string,
): Promise<AuthResult<{ needsTotp: true; userId: string } | ({ needsTotp: false } & LoggedIn)>> {
  const email = parseEmail(rawEmail)?.email ?? normalizeEmail(rawEmail)
  const key = `${ip}:${email}`
  if (!loginLimiter.check(key).allowed) return fail('rate-limited')
  loginLimiter.hit(key)

  const user = await c.db.findUserByEmail(email)
  if (!user || !user.passwordHash) {
    await verifyDecoy(password)
    return fail('invalid-credentials')
  }

  // A locked account answers like a wrong password, so as not to reveal that it exists
  await c.db.clearExpiredLock(user.id)
  const attempts = await c.db.countLoginAttempt(user.id)
  const stillLocked = user.lockedAt !== null && user.lockedAt.getTime() > Date.now()
  if (stillLocked || attempts > MAX_FAILED_ATTEMPTS) {
    await verifyDecoy(password)
    return fail('invalid-credentials')
  }

  if (!(await verifyPassword(user.passwordHash, password))) {
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      await c.db.updateUser(user.id, { lockedAt: new Date(Date.now() + LOCKOUT_DURATION_MS) })
    }
    return fail('invalid-credentials')
  }

  loginLimiter.clear(key)
  await c.db.updateUser(user.id, { failedLoginAttempts: 0, lockedAt: null })

  // silently rehash if parameters have been upgraded
  if (needsRehash(user.passwordHash)) {
    await c.db.updateUser(user.id, { passwordHash: await hashPassword(password) })
  }

  if (await c.db.findTotpCredential(user.id)) {
    return { ok: true, data: { needsTotp: true, userId: user.id } }
  }
  return { ok: true, data: { needsTotp: false, ...(await startSession(c, user)) } }
}

// ── Two-factor ────────────────────────────────────────────────

export async function setupTotp(
  c: ResolvedAuthConfig,
  userId: string,
): Promise<AuthResult<{ secret: string; backupCodes: string[] }>> {
  const secret = generateTotpSecret()
  const backupCodes = generateBackupCodes(10)
  const enabled = await c.db.enableTotp(userId, encryptTotpSecret(secret, c.secret), backupCodes.map(hashBackupCode))
  if (!enabled) return fail('totp-already-enabled')
  return { ok: true, data: { secret, backupCodes } }
}

/** Counts a second-factor guess. Codes and backup codes share one limit. */
function countSecondFactorAttempt(userId: string): boolean {
  if (!totpLimiter.check(userId).allowed) return false
  totpLimiter.hit(userId)
  return true
}

async function finishSecondFactor(c: ResolvedAuthConfig, userId: string): Promise<AuthResult<LoggedIn>> {
  totpLimiter.clear(userId)
  const user = await c.db.findUserById(userId)
  if (!user) return fail('invalid-credentials')
  return { ok: true, data: await startSession(c, user) }
}

export async function completeTotpLogin(c: ResolvedAuthConfig, userId: string, code: string): Promise<AuthResult<LoggedIn>> {
  if (!countSecondFactorAttempt(userId)) return fail('rate-limited')

  const credential = await c.db.findTotpCredential(userId)
  const secret = credential && decryptTotpSecret(credential.secret, c.secret)
  if (!secret) return fail('totp-invalid')

  const { valid, usedCounter } = verifyTotpCode(secret, code)
  if (!valid || usedCounter === null) return fail('totp-invalid')

  // reject replay within the drift window
  if (!(await c.db.claimTotpCounter(userId, usedCounter))) return fail('totp-invalid')

  return finishSecondFactor(c, userId)
}

export async function verifyBackupCode(c: ResolvedAuthConfig, userId: string, code: string): Promise<AuthResult<LoggedIn>> {
  if (!countSecondFactorAttempt(userId)) return fail('rate-limited')
  if (!(await c.db.useBackupCode(userId, hashBackupCode(code.trim())))) return fail('backup-code-invalid')
  return finishSecondFactor(c, userId)
}

// ── Password reset ────────────────────────────────────────────

/** Returns null when there is nothing to send. Callers must reply the same either way. */
export async function createPasswordResetToken(
  c: ResolvedAuthConfig,
  rawEmail: string,
): Promise<{ email: string; token: string } | null> {
  const email = parseEmail(rawEmail)?.email
  if (!email || !resetLimiter.check(email).allowed) return null
  resetLimiter.hit(email)

  const user = await c.db.findUserByEmail(email)
  if (!user) return null

  await c.db.deleteExpiredOtpTokens(user.id)

  const token = generateOtpToken()
  await c.db.createOtpToken({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    type: 'password-reset',
    expiresAt: new Date(Date.now() + 1000 * 60 * 60), // 1 hour
  })

  return { email, token }
}

export async function confirmPasswordReset(
  c: ResolvedAuthConfig,
  token: string,
  newPassword: string,
): Promise<AuthResult<null>> {
  // checked first, so that a rejected password does not use up the link
  if (!isAcceptablePassword(newPassword)) return fail('invalid-input')

  const userId = await c.db.consumeOtpToken(hashSessionToken(token), 'password-reset')
  if (!userId) return fail('token-invalid')

  const passwordHash = await hashPassword(newPassword)
  await c.db.updateUser(userId, { passwordHash, failedLoginAttempts: 0, lockedAt: null })
  await c.db.deleteUserOtpTokens(userId, 'password-reset')
  await c.db.deleteAllUserSessions(userId)

  return { ok: true, data: null }
}
