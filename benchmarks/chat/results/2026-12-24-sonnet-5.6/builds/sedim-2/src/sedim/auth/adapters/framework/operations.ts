import { hashPassword, verifyPassword, needsRehash } from '../../core/hash-password'
import { generateSessionToken, hashSessionToken, generateOtpToken } from '../../core/generate-token'
import { buildSession, validateSession } from '../../core/session'
import { buildLoginKey, buildSignupKey, emailLimiter, loginLimiter, signupLimiter } from '../../core/rate-limit'
import type { DatabaseAdapter, User } from '../types'
import type { Session } from '../../core/session'

// ── Result types ──────────────────────────────────────────────

export type AuthResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: AuthError }

export type AuthError =
  | 'invalid-credentials'
  | 'email-taken'
  | 'user-not-found'
  | 'token-expired'
  | 'token-invalid'
  | 'totp-invalid'
  | 'totp-not-enabled'
  | 'totp-already-enabled'
  | 'email-unverified'
  | 'backup-code-invalid'
  | 'oauth-state-mismatch'
  | 'oauth-provider-unknown'
  | 'oauth-exchange-failed'
  | 'oauth-email-unverified'
  | 'account-locked'
  | 'rate-limited'

/** True if every value is a non-empty string. Request bodies are untrusted, so check before use. */
export function isText(...values: unknown[]): boolean {
  return values.every(v => typeof v === 'string' && v !== '')
}

// one address must be one account, however it is typed
const normalizeEmail = (email: string) => email.trim().toLowerCase()

/** Two requests can both see that an email is free. The slower one then gets the first one's account. */
async function createUserOnce(
  db: DatabaseAdapter,
  data: { email: string; passwordHash: string | null },
): Promise<{ user: User; isNew: boolean }> {
  try {
    return { user: await db.createUser(data), isNew: true }
  } catch (err) {
    const user = await db.findUserByEmail(data.email)
    if (user) return { user, isNew: false }
    throw err
  }
}

// verified when there is no account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined

// ── Lockout constants ──────────────────────────────────────────
const MAX_FAILED_ATTEMPTS = 10
const LOCKOUT_DURATION_MS = 15 * 60 * 1000 // 15 minutes

// ── Signup ────────────────────────────────────────────────────

export async function signupWithPassword(
  db: DatabaseAdapter,
  ip: string,
  email: string,
  password: string,
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  email = normalizeEmail(email)
  const limitKey = buildSignupKey(ip, email)
  if (!(await signupLimiter.take(limitKey))) return { ok: false, error: 'rate-limited' }

  const existing = await db.findUserByEmail(email)
  if (existing) {
    return { ok: false, error: 'email-taken' }
  }

  const passwordHash = await hashPassword(password)
  const { user, isNew } = await createUserOnce(db, { email, passwordHash })
  if (!isNew) return { ok: false, error: 'email-taken' }

  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), user.id)
  await db.createSession(session)

  await signupLimiter.clear(limitKey)
  return { ok: true, data: { user, token, session } }
}

// ── Login ─────────────────────────────────────────────────────

export async function loginWithPassword(
  db: DatabaseAdapter,
  ip: string,
  email: string,
  password: string,
): Promise<AuthResult<SignIn>> {
  email = normalizeEmail(email)
  const limitKey = buildLoginKey(ip, email)
  if (!(await loginLimiter.take(limitKey))) return { ok: false, error: 'rate-limited' }

  const user = await db.findUserByEmail(email)
  if (!user || !user.passwordHash) {
    decoyHash ??= hashPassword(generateOtpToken())
    await verifyPassword(await decoyHash, password)
    return { ok: false, error: 'invalid-credentials' }
  }

  // Check account lockout
  if (user.lockedAt !== null && user.lockedAt.getTime() > Date.now()) {
    return { ok: false, error: 'account-locked' }
  }

  const valid = await verifyPassword(user.passwordHash, password)
  if (!valid) {
    const attempts = (user.failedLoginAttempts ?? 0) + 1
    const updates: Partial<Pick<User, 'failedLoginAttempts' | 'lockedAt'>> = { failedLoginAttempts: attempts }
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      updates.lockedAt = new Date(Date.now() + LOCKOUT_DURATION_MS)
    }
    await db.updateUser(user.id, updates)
    return { ok: false, error: 'invalid-credentials' }
  }

  // Correct password: forget the failed attempts
  await loginLimiter.clear(limitKey)
  if (user.failedLoginAttempts > 0 || user.lockedAt !== null) {
    await db.updateUser(user.id, { failedLoginAttempts: 0, lockedAt: null })
  }

  // silently rehash if parameters have been upgraded
  if (needsRehash(user.passwordHash)) {
    const newHash = await hashPassword(password)
    await db.updateUser(user.id, { passwordHash: newHash })
  }

  return { ok: true, data: await signIn(db, user) }
}

export interface SignIn {
  user: User
  /** Empty when needsTotp is true: there is no session until the second step. */
  token: string
  session: Session
  needsTotp: boolean
}

/** Last step of every first factor (password, magic link, OAuth), so none of them can skip 2FA. */
async function signIn(db: DatabaseAdapter, user: User): Promise<SignIn> {
  return { ...(await startSession(db, user)), needsTotp: false }
}

async function startSession(db: DatabaseAdapter, user: User): Promise<{ user: User; token: string; session: Session }> {
  const token = generateSessionToken()
  const session = buildSession(hashSessionToken(token), user.id)
  await db.createSession(session)
  return { user, token, session }
}

export async function logout(db: DatabaseAdapter, tokenHash: string): Promise<void> {
  await db.deleteSession(tokenHash)
}

// ── Session validation ────────────────────────────────────────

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

  if (result.extended) {
    await db.updateSessionExpiry(tokenHash, result.session.expiresAt)
  }

  const user = await db.findUserById(result.session.userId)
  if (!user) {
    await db.deleteSession(tokenHash)
    return null
  }

  return { user, session: result.session }
}

// ── Session revocation ─────────────────────────────────────────

export interface SessionInfo {
  id: string
  expiresAt: Date
  fresh: boolean
  createdAt: Date
}

/** Ends one of the user's own sessions. Any other id is ignored. */
export async function revokeSession(
  db: DatabaseAdapter,
  userId: string,
  sessionId: string,
): Promise<void> {
  const own = await db.findAllUserSessions(userId)
  if (own.some(s => s.id === sessionId)) await db.deleteSessionById(sessionId)
}

export async function revokeAllSessions(
  db: DatabaseAdapter,
  userId: string,
): Promise<void> {
  await db.deleteAllUserSessions(userId)
}

/**
 * Returns safe session metadata — never the token hash.
 * The raw Session.id is the token hash, so we strip it.
 */
export async function listUserSessions(
  db: DatabaseAdapter,
  userId: string,
): Promise<SessionInfo[]> {
  const sessions = await db.findAllUserSessions(userId)
  return sessions.map(s => ({
    id: s.id,
    expiresAt: s.expiresAt,
    fresh: s.fresh,
    createdAt: s.createdAt,
  }))
}

// ── Password reset ────────────────────────────────────────────

export async function createPasswordResetToken(
  db: DatabaseAdapter,
  email: string,
): Promise<AuthResult<{ token: string; userId: string }>> {
  email = normalizeEmail(email)
  // always return ok — don't leak whether email exists, or that the inbox hit its limit
  const nothingToSend = { ok: true, data: { token: '', userId: '' } } as const
  const key = `reset:${email}`
  if (!(await emailLimiter.take(key))) return nothingToSend

  const user = await db.findUserByEmail(email)
  if (!user) return nothingToSend

  await db.deleteExpiredOtpTokens(user.id)

  const token = generateOtpToken()
  const tokenHash = hashSessionToken(token)

  await db.createOtpToken({
    userId: user.id,
    tokenHash,
    type: 'password-reset',
    expiresAt: new Date(Date.now() + 1000 * 60 * 60), // 1 hour
  })

  return { ok: true, data: { token, userId: user.id } }
}

export async function confirmPasswordReset(
  db: DatabaseAdapter,
  token: string,
  newPassword: string,
): Promise<AuthResult<{ user: User }>> {
  const tokenHash = hashSessionToken(token)
  const otp = await db.findOtpToken(tokenHash, 'password-reset')

  if (!otp) return { ok: false, error: 'token-invalid' }
  if (otp.expiresAt < new Date()) {
    await db.deleteOtpToken(otp.id)
    return { ok: false, error: 'token-expired' }
  }

  await db.deleteOtpToken(otp.id)

  const newHash = await hashPassword(newPassword)
  const user = await db.updateUser(otp.userId, { passwordHash: newHash, emailVerified: true })

  // invalidate all existing sessions on password reset
  await db.deleteAllUserSessions(otp.userId)

  return { ok: true, data: { user } }
}

