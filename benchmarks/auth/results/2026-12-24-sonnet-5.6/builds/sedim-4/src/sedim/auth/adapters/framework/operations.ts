import { createHash, randomBytes } from 'node:crypto'
import { domainToASCII } from 'node:url'
import { hashPassword, verifyPassword, needsRehash } from '../../core/hash-password'
import { generateSessionToken, hashSessionToken, generateOtpToken, hashBackupCode, generateBackupCodes } from '../../core/generate-token'
import { buildSession, validateSession, type Session } from '../../core/session'
import { generateTotpSecret, verifyTotpCode } from '../../core/totp'
import { encryptTotpSecret, decryptTotpSecret } from '../../core/totp-crypto'
import { createRateLimiter } from '../../core/rate-limit'
import type { User } from '../types'
import type { ResolvedAuthConfig } from './framework-config'

export type AuthError =
  | 'invalid input'
  | 'invalid email or password'
  | 'email already taken'
  | 'invalid invite code'
  | 'email domain not allowed'
  | 'invalid code'
  | 'invalid or expired token'
  | 'two-factor is already on'
  | 'too many attempts, try again later'

export type AuthResult<T> = { ok: true; data: T } | { ok: false; status: number; error: AuthError }

const ok = <T>(data: T) => ({ ok: true, data }) as const
const fail = (status: number, error: AuthError) => ({ ok: false, status, error }) as const
const tooMany = () => fail(429, 'too many attempts, try again later')

export interface NewSession { user: User; token: string; session: Session }

const MINUTE = 60 * 1000
const MIN_PASSWORD = 8
const MAX_PASSWORD = 1024
const MAX_FAILED_ATTEMPTS = 10
const LOCKOUT_MS = 15 * MINUTE

const loginLimiter = createRateLimiter(5, 15 * MINUTE)        // per email + ip
const loginIpLimiter = createRateLimiter(100, 15 * MINUTE)    // per ip, across emails
const signupLimiter = createRateLimiter(20, 15 * MINUTE)      // refused signups per ip
const resetLimiter = createRateLimiter(3, 15 * MINUTE)        // per email
const secondFactorLimiter = createRateLimiter(5, 5 * MINUTE)  // per user

const loginKey = (email: string, ip: string) => `${email}|${ip}`

export const hashInvite = (code: string) => createHash('sha256').update(code).digest('hex')

// one address must be one account, however it is typed
export const normalizeEmail = (email: string) => email.trim().toLowerCase()

/** True if every value is a non-empty string. Request bodies are untrusted, so check before use. */
export function isText(...values: unknown[]): boolean {
  return values.every(v => typeof v === 'string' && v !== '')
}

// ASCII only, so that a look-alike or alternate spelling of a blocked domain cannot get in
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z][a-z0-9-]*$/

const isEmail = (email: string) => email.length <= 254 && EMAIL.test(email)
const isPassword = (password: string) => password.length >= MIN_PASSWORD && password.length <= MAX_PASSWORD

export function isBlockedDomain(email: string, blocked: string[]): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return blocked.some(entry => {
    const b = domainToASCII(entry.trim().replace(/^@/, '').replace(/\.$/, ''))
    return b !== '' && (domain === b || domain.endsWith(`.${b}`))
  })
}

// ── Sessions ──────────────────────────────────────────────────

async function startSession(c: ResolvedAuthConfig, user: User): Promise<NewSession> {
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
  const user = result && await c.db.findUserById(result.session.userId)
  if (!result || !user) {
    await c.db.deleteSession(tokenHash)
    return null
  }
  if (result.extended) await c.db.updateSessionExpiry(tokenHash, result.session.expiresAt)

  return { user, session: result.session }
}

export async function logout(c: ResolvedAuthConfig, rawToken: string): Promise<void> {
  await c.db.deleteSession(hashSessionToken(rawToken))
}

// The stored id is the token hash, which clients must not see. They get a hash of it.
const publicSessionId = (session: Session) =>
  createHash('sha256').update(`sedim-session-id-v1:${session.id}`).digest('hex')

export async function listUserSessions(c: ResolvedAuthConfig, userId: string) {
  const all = await c.db.findAllUserSessions(userId)
  return all
    .filter(s => s.expiresAt.getTime() > Date.now())
    .map(s => ({ id: publicSessionId(s), createdAt: s.createdAt }))
}

/** Ends one of the user's own sessions. Any other id is ignored. Returns the token hash ended. */
export async function revokeSession(c: ResolvedAuthConfig, userId: string, id: string): Promise<string | null> {
  const own = await c.db.findAllUserSessions(userId)
  const match = own.find(s => publicSessionId(s) === id)
  if (!match) return null
  await c.db.deleteSession(match.id)
  return match.id
}

// ── Signup ────────────────────────────────────────────────────

export async function signup(
  c: ResolvedAuthConfig,
  ip: string,
  input: { email: string; password: string; inviteCode: string },
): Promise<AuthResult<NewSession>> {
  const email = normalizeEmail(input.email)
  if (!isEmail(email) || !isPassword(input.password)) return fail(400, 'invalid input')

  const refuse = (status: number, error: AuthError) =>
    signupLimiter.attempt(ip) ? fail(status, error) : tooMany()

  if (isBlockedDomain(email, c.blockedDomains)) return refuse(403, 'email domain not allowed')

  // the invite comes first, so that only invited people can learn whether an email has an account
  const codeHash = hashInvite(input.inviteCode)
  if (!await c.db.isInviteUnused(codeHash)) return refuse(403, 'invalid invite code')
  if (await c.db.findUserByEmail(email)) return refuse(409, 'email already taken')

  const passwordHash = await hashPassword(input.password)
  if (!await c.db.claimInvite(codeHash)) return refuse(403, 'invalid invite code')

  let user: User | null = null
  try {
    user = await c.db.createUser({ email, passwordHash })
  } finally {
    if (!user) await c.db.releaseInvite(codeHash)
  }
  if (!user) return refuse(409, 'email already taken')

  return ok(await startSession(c, user))
}

export async function createInvite(c: ResolvedAuthConfig, adminId: string): Promise<string> {
  const code = randomBytes(24).toString('base64url')
  await c.db.createInvite(hashInvite(code), adminId)
  return code
}

// ── Login ─────────────────────────────────────────────────────

// verified when there is no account, so that the reply takes as long as a wrong password
let decoyHash: Promise<string> | undefined

export async function login(
  c: ResolvedAuthConfig,
  ip: string,
  emailInput: string,
  password: string,
): Promise<AuthResult<{ totp: true; user: User } | ({ totp: false } & NewSession)>> {
  const email = normalizeEmail(emailInput)
  const invalid = fail(401, 'invalid email or password')
  if (!isEmail(email) || password.length > MAX_PASSWORD) return invalid
  if (!loginIpLimiter.attempt(ip) || !loginLimiter.attempt(loginKey(email, ip))) return tooMany()

  const user = await c.db.findUserByEmail(email)
  if (!user?.passwordHash) {
    decoyHash ??= hashPassword(generateOtpToken())
    await verifyPassword(await decoyHash, password)
    return invalid
  }

  const valid = await verifyPassword(user.passwordHash, password)

  // a locked account answers like a wrong password, so it does not reveal that it exists
  if (user.lockedAt) {
    if (user.lockedAt.getTime() > Date.now()) return invalid
    await c.db.clearFailedLogins(user.id)
  }
  if (!valid) {
    await c.db.recordFailedLogin(user.id, MAX_FAILED_ATTEMPTS, new Date(Date.now() + LOCKOUT_MS))
    return invalid
  }

  loginLimiter.clear(loginKey(email, ip))
  if (user.failedLoginAttempts > 0) await c.db.clearFailedLogins(user.id)

  let current: User = user
  if (needsRehash(user.passwordHash)) {
    await c.db.rehashPassword(user.id, user.passwordHash, await hashPassword(password))
    current = await c.db.findUserById(user.id) ?? user
  }

  if (await c.db.findTotpCredential(user.id)) return ok({ totp: true as const, user: current })

  const started = await startSession(c, current)
  // a password reset may have finished while the old password was being checked
  if ((await c.db.findUserById(user.id))?.passwordHash !== current.passwordHash) {
    await c.db.deleteSession(started.session.id)
    return invalid
  }
  return ok({ totp: false as const, ...started })
}

// ── Two-factor ────────────────────────────────────────────────

export async function setupTotp(
  c: ResolvedAuthConfig,
  userId: string,
): Promise<AuthResult<{ secret: string; backupCodes: string[] }>> {
  const secret = generateTotpSecret()
  const backupCodes = generateBackupCodes(10)
  const created = await c.db.createTotp(
    userId,
    encryptTotpSecret(secret, c.secret),
    backupCodes.map(code => hashBackupCode(code, c.secret)),
  )
  return created ? ok({ secret, backupCodes }) : fail(409, 'two-factor is already on')
}

export async function completeTotpLogin(c: ResolvedAuthConfig, user: User, code: string): Promise<AuthResult<NewSession>> {
  if (!secondFactorLimiter.attempt(user.id)) return tooMany()

  const credential = await c.db.findTotpCredential(user.id)
  const secret = credential && decryptTotpSecret(credential.secret, c.secret)
  if (!secret) return fail(401, 'invalid code')

  const { valid, usedCounter } = verifyTotpCode(secret, code)
  // advancing the counter also rejects a replay of a code already used
  if (!valid || usedCounter === null || !await c.db.advanceTotpCounter(user.id, usedCounter)) {
    return fail(401, 'invalid code')
  }

  secondFactorLimiter.clear(user.id)
  return ok(await startSession(c, user))
}

export async function completeBackupLogin(c: ResolvedAuthConfig, user: User, code: string): Promise<AuthResult<NewSession>> {
  if (!secondFactorLimiter.attempt(user.id)) return tooMany()
  if (!await c.db.consumeBackupCode(user.id, hashBackupCode(code, c.secret))) return fail(401, 'invalid code')

  secondFactorLimiter.clear(user.id)
  return ok(await startSession(c, user))
}

// ── Password reset ────────────────────────────────────────────

/** Returns what to email, or null. Callers reply the same either way. */
export async function createPasswordResetToken(
  c: ResolvedAuthConfig,
  emailInput: string,
): Promise<{ email: string; token: string } | null> {
  const email = normalizeEmail(emailInput)
  if (!isEmail(email) || !resetLimiter.attempt(email)) return null

  const user = await c.db.findUserByEmail(email)
  if (!user) return null

  const token = generateOtpToken()
  await c.db.createOtpToken({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    type: 'password-reset',
    expiresAt: new Date(Date.now() + 60 * MINUTE),
  })
  return { email: user.email, token }
}

export async function confirmPasswordReset(
  c: ResolvedAuthConfig,
  token: string,
  newPassword: string,
): Promise<AuthResult<null>> {
  const invalid = fail(400, 'invalid or expired token')
  const tokenHash = hashSessionToken(token)
  const found = await c.db.findOtpToken(tokenHash, 'password-reset')
  if (!found || found.expiresAt < new Date()) return invalid
  // checked before the token is consumed, so that the user can try again
  if (!isPassword(newPassword)) return fail(400, 'invalid input')

  const passwordHash = await hashPassword(newPassword)
  const otp = await c.db.consumeOtpToken(tokenHash, 'password-reset')
  if (!otp) return invalid

  await c.db.setPassword(otp.userId, passwordHash)
  await c.db.deleteAllUserSessions(otp.userId)
  await c.db.deleteUserOtpTokens(otp.userId, 'password-reset')

  const user = await c.db.findUserById(otp.userId)
  if (user) loginLimiter.clear(`${user.email}|`, true)
  return ok(null)
}
