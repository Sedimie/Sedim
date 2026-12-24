import { hashPassword, verifyPassword, needsRehash } from '../../core/hash-password.js'
import { generateSessionToken, hashSessionToken, generateOtpToken, hashBackupCode, generateBackupCodes } from '../../core/generate-token.js'
import { buildSession, validateSession } from '../../core/session.js'
import { generatePkcePair, buildAuthorizationUrl } from '../../core/pkce.js'
import { generateTotpSecret, verifyTotpCode, buildTotpUri } from '../../core/totp.js'
import { decryptTotpSecret, encryptTotpSecret } from '../../core/totp-crypto.js'
import { validateIdToken, extractEmailFromClaims, hasOIDC } from '../../core/oidc.js'
import { buildEmailKey, buildLoginKey, buildSignupKey, buildTotpKey, emailLimiter, loginLimiter, signupLimiter, totpLimiter } from '../../core/rate-limit.js'
import { createAccessToken, hashRefreshToken, ACCESS_TOKEN_TTL_MS } from '../../core/jwt.js'
import { requireRole, hasPermission, hasMinimumRole, type Action, type Resource } from '../../core/rbac.js'
import { evaluateAbac, type AbacResult, type AbacPolicy, type AbacContext, type SubjectAttributes, type ResourceAttributes } from '../../core/abac.js'
import type { DatabaseAdapter, User } from '../types.js'
import type { Session } from '../../core/session.js'
import type { ResolvedAuthConfig, OAuthProfile } from './framework-config.js'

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

// #if email-password | magic-link | oauth-*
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
// #endif

// #if email-password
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
// #endif

export interface SignIn {
  user: User
  /** Empty when needsTotp is true: there is no session until the second step. */
  token: string
  session: Session
  needsTotp: boolean
}

/** Last step of every first factor (password, magic link, OAuth), so none of them can skip 2FA. */
async function signIn(db: DatabaseAdapter, user: User): Promise<SignIn> {
  // #if totp
  if (await db.findTotpCredential(user.id)) {
    return { user, token: '', session: {} as Session, needsTotp: true }
  }
  // #endif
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

// #if magic-link | oauth-*
/**
 * Call when a sign-in proves the user owns the email address. If the account never proved
 * that before, someone else may have created it, so its password, 2FA and sessions are removed.
 * The owner can set a new password with a reset.
 */
async function confirmEmail(db: DatabaseAdapter, user: User): Promise<User> {
  if (user.emailVerified) return user
  await db.deleteAllUserSessions(user.id)
  await db.deleteTotpCredential(user.id)
  await db.deleteAllBackupCodes(user.id)
  return db.updateUser(user.id, { emailVerified: true, passwordHash: null })
}
// #endif

// #if totp
/**
 * Confirms the address of a signed-in user without replacing their password.
 * The link only works in that user's own session: otherwise the owner of the address could
 * be tricked into confirming an account that somebody else created with it.
 */
export async function createEmailVerification(
  db: DatabaseAdapter,
  user: User,
): Promise<AuthResult<{ token: string }>> {
  if (!(await emailLimiter.take(`verify:${user.email}`))) return { ok: false, error: 'rate-limited' }
  const token = generateOtpToken()
  await db.createOtpToken({
    userId: user.id,
    tokenHash: hashSessionToken(token),
    type: 'email-verification',
    expiresAt: new Date(Date.now() + 1000 * 60 * 60), // 1 hour
  })
  return { ok: true, data: { token } }
}

export async function verifyEmail(
  db: DatabaseAdapter,
  userId: string,
  token: string,
): Promise<AuthResult<{ user: User }>> {
  const otp = await db.findOtpToken(hashSessionToken(token), 'email-verification')
  if (!otp || otp.userId !== userId) return { ok: false, error: 'token-invalid' }
  await db.deleteOtpToken(otp.id)
  if (otp.expiresAt < new Date()) return { ok: false, error: 'token-expired' }
  return { ok: true, data: { user: await db.updateUser(userId, { emailVerified: true }) } }
}
// #endif

// #if magic-link
// ── Magic link ────────────────────────────────────────────────

export async function createMagicLink(
  db: DatabaseAdapter,
  email: string,
  ip?: string,
): Promise<AuthResult<{ token: string; userId: string }>> {
  email = normalizeEmail(email)
  if (ip && !(await emailLimiter.take(buildEmailKey(email)))) {
    return { ok: false, error: 'rate-limited' }
  }

  let user = await db.findUserByEmail(email)

  // create account if it doesn't exist — magic link is also signup
  if (!user) {
    user = (await createUserOnce(db, { email, passwordHash: null })).user
  }

  await db.deleteExpiredOtpTokens(user.id)

  const token = generateOtpToken()
  const tokenHash = hashSessionToken(token)

  await db.createOtpToken({
    userId: user.id,
    tokenHash,
    type: 'magic-link',
    expiresAt: new Date(Date.now() + 1000 * 60 * 15), // 15 minutes
  })

  return { ok: true, data: { token, userId: user.id } }
}

export async function verifyMagicLink(
  db: DatabaseAdapter,
  token: string,
): Promise<AuthResult<SignIn>> {
  const tokenHash = hashSessionToken(token)
  const otp = await db.findOtpToken(tokenHash, 'magic-link')

  if (!otp) return { ok: false, error: 'token-invalid' }
  if (otp.expiresAt < new Date()) {
    await db.deleteOtpToken(otp.id)
    return { ok: false, error: 'token-expired' }
  }

  await db.deleteOtpToken(otp.id)

  const found = await db.findUserById(otp.userId)
  if (!found) return { ok: false, error: 'user-not-found' }
  const user = await confirmEmail(db, found)

  return { ok: true, data: await signIn(db, user) }
}
// #endif

// #if oauth-*
// ── OAuth ─────────────────────────────────────────────────────

export function createOAuthRedirect(
  config: ResolvedAuthConfig,
  providerId: string,
): AuthResult<{ url: URL; codeVerifier: string; state: string }> {
  const provider = config.providerMap.get(providerId)
  if (!provider) return { ok: false, error: 'oauth-provider-unknown' }

  const { codeVerifier, codeChallenge } = generatePkcePair()
  const state = generateOtpToken()

  const url = buildAuthorizationUrl(provider.authorizationUrl, {
    clientId: provider.clientId,
    redirectUri: `${config.basePath}/oauth/${providerId}/callback`,
    scope: provider.scopes,
    state,
    codeChallenge,
  })

  return { ok: true, data: { url, codeVerifier, state } }
}

export async function handleOAuthCallback(
  db: DatabaseAdapter,
  config: ResolvedAuthConfig,
  providerId: string,
  code: string,
  codeVerifier: string,
): Promise<AuthResult<SignIn>> {
  const provider = config.providerMap.get(providerId)
  if (!provider) return { ok: false, error: 'oauth-provider-unknown' }

  // exchange code for access token (+ id_token if OIDC)
  let accessToken: string
  let idToken: string | undefined
  try {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${config.basePath}/oauth/${providerId}/callback`,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
      code_verifier: codeVerifier,
    })

    const res = await fetch(provider.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params,
    })

    if (!res.ok) return { ok: false, error: 'oauth-exchange-failed' }
    const data = await res.json() as Record<string, unknown>
    accessToken = String(data['access_token'])
    if (data['id_token']) idToken = String(data['id_token'])
  } catch {
    return { ok: false, error: 'oauth-exchange-failed' }
  }

  let profile: OAuthProfile
  try {
    if (provider.discoveryUrl) {
      const claims = await validateIdToken(idToken ?? '', provider.discoveryUrl, provider.oidcClientId ?? provider.clientId)
      const { email, emailVerified } = extractEmailFromClaims(claims) ?? { email: '', emailVerified: false }
      profile = { providerUserId: String(claims.sub), email, emailVerified }
    } else {
      const get = async (url: string): Promise<unknown> => {
        const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
        if (!res.ok) throw new Error(`${url} returned ${res.status}`)
        return res.json()
      }
      profile = provider.mapProfile((await get(provider.userinfoUrl)) as Record<string, unknown>)
      if (provider.emailsUrl) {
        const emails = (await get(provider.emailsUrl)) as { email: string; primary: boolean; verified: boolean }[]
        const primary = emails.find(e => e.primary)
        profile = { ...profile, email: primary?.email ?? '', emailVerified: primary?.verified === true }
      }
    }
  } catch {
    return { ok: false, error: 'oauth-exchange-failed' }
  }

  let user: User
  const existingAccount = await db.findOAuthAccount(providerId, profile.providerUserId)

  if (existingAccount) {
    const found = await db.findUserById(existingAccount.userId)
    if (!found) return { ok: false, error: 'user-not-found' }
    user = found
  } else {
    // An unverified address may belong to someone else, so it must never open or create an account.
    if (!profile.emailVerified || !profile.email) return { ok: false, error: 'oauth-email-unverified' }
    const email = normalizeEmail(profile.email)
    const owner = (await db.findUserByEmail(email)) ?? (await createUserOnce(db, { email, passwordHash: null })).user
    user = await confirmEmail(db, owner)
    await db.createOAuthAccount({ providerId, providerUserId: profile.providerUserId, userId: user.id })
  }

  return { ok: true, data: await signIn(db, user) }
}
// #endif

// #if totp
// ── TOTP ──────────────────────────────────────────────────────

const TOTP_SETUP_TTL_MS = 1000 * 60 * 10

/**
 * First step of turning on 2FA. Nothing is saved until enableTotp sees a correct code, so a
 * failed scan cannot lock anyone out. The client sends setupToken back with that code.
 */
export async function startTotpSetup(
  db: DatabaseAdapter,
  user: User,
  authSecret: string,
  issuer: string,
): Promise<AuthResult<{ setupToken: string; secret: string; uri: string }>> {
  // The first proof of an address removes 2FA (see confirmEmail), so it has to come first.
  if (!user.emailVerified) return { ok: false, error: 'email-unverified' }
  if (await db.findTotpCredential(user.id)) return { ok: false, error: 'totp-already-enabled' }

  const secret = generateTotpSecret()
  const setupToken = encryptTotpSecret(`${Date.now() + TOTP_SETUP_TTL_MS}.${user.id}.${secret}`, authSecret)
  return { ok: true, data: { setupToken, secret, uri: buildTotpUri(secret, user.email, issuer) } }
}

/** Second step: turns 2FA on. The backup codes are returned once and only stored hashed. */
export async function enableTotp(
  db: DatabaseAdapter,
  authSecret: string,
  userId: string,
  setupToken: string,
  code: string,
): Promise<AuthResult<{ backupCodes: string[] }>> {
  const [, expiresAt, owner, secret] =
    decryptTotpSecret(setupToken, authSecret)?.match(/^(\d+)\.(.+)\.([^.]+)$/) ?? []
  if (!secret || owner !== userId) return { ok: false, error: 'token-invalid' }
  if (Date.now() > Number(expiresAt)) return { ok: false, error: 'token-expired' }
  if (await db.findTotpCredential(userId)) return { ok: false, error: 'totp-already-enabled' }

  const { valid, usedCounter } = verifyTotpCode(secret, code)
  if (!valid) return { ok: false, error: 'totp-invalid' }

  // Codes first: if saving stops halfway, 2FA is off instead of on without backup codes.
  const backupCodes = generateBackupCodes(10)
  await db.deleteAllBackupCodes(userId)
  await db.createBackupCodes(
    backupCodes.map(c => ({ codeHash: hashBackupCode(c), userId, id: crypto.randomUUID(), usedAt: null })),
  )
  await db.createTotpCredential({ userId, secret: encryptTotpSecret(secret, authSecret), lastUsedCounter: usedCounter })

  return { ok: true, data: { backupCodes } }
}

/** Turns 2FA off. Needs an authenticator or backup code, so a stolen session is not enough. */
export async function disableTotp(
  db: DatabaseAdapter,
  authSecret: string,
  userId: string,
  code: string,
): Promise<AuthResult<{ ok: true }>> {
  if (!(await totpLimiter.take(buildTotpKey(userId)))) return { ok: false, error: 'rate-limited' }
  const error = code.includes('-')
    ? await consumeBackupCode(db, userId, code)
    : await consumeTotpCode(db, authSecret, userId, code)
  if (error) return { ok: false, error }

  await totpLimiter.clear(buildTotpKey(userId))
  await db.deleteTotpCredential(userId)
  await db.deleteAllBackupCodes(userId)
  return { ok: true, data: { ok: true } }
}

/** Accepts each code once. Returns the error, or null when the code is right. */
async function consumeTotpCode(
  db: DatabaseAdapter,
  authSecret: string,
  userId: string,
  code: string,
): Promise<AuthError | null> {
  const credential = await db.findTotpCredential(userId)
  if (!credential) return 'totp-not-enabled'

  const secret = decryptTotpSecret(credential.secret, authSecret)
  if (!secret) return 'totp-invalid'

  const { valid, usedCounter } = verifyTotpCode(secret, code)
  if (!valid || usedCounter === null) return 'totp-invalid'
  if (credential.lastUsedCounter !== null && usedCounter <= credential.lastUsedCounter) return 'totp-invalid'

  await db.updateTotpLastUsedCounter(userId, usedCounter)
  return null
}

async function consumeBackupCode(db: DatabaseAdapter, userId: string, rawCode: string): Promise<AuthError | null> {
  const backupCode = await db.findBackupCode(userId, hashBackupCode(rawCode))
  if (!backupCode || backupCode.usedAt !== null) return 'backup-code-invalid'
  await db.markBackupCodeUsed(backupCode.id)
  return null
}

export async function completeTotpLogin(
  db: DatabaseAdapter,
  authSecret: string,
  userId: string,
  code: string,
  ip?: string,
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  if (ip && !(await totpLimiter.take(buildTotpKey(userId)))) {
    return { ok: false, error: 'rate-limited' }
  }

  const error = await consumeTotpCode(db, authSecret, userId, code)
  if (error) return { ok: false, error }

  if (ip) await totpLimiter.clear(buildTotpKey(userId))
  const user = await db.findUserById(userId)
  if (!user) return { ok: false, error: 'user-not-found' }

  return { ok: true, data: await startSession(db, user) }
}

export async function verifyBackupCode(
  db: DatabaseAdapter,
  userId: string,
  rawCode: string,
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  if (!(await totpLimiter.take(buildTotpKey(userId)))) return { ok: false, error: 'rate-limited' }

  const error = await consumeBackupCode(db, userId, rawCode)
  if (error) return { ok: false, error }
  await totpLimiter.clear(buildTotpKey(userId))

  const user = await db.findUserById(userId)
  if (!user) return { ok: false, error: 'user-not-found' }

  return { ok: true, data: await startSession(db, user) }
}
// #endif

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

// #if email-password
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
// #endif

// #if jwt
// ── JWT refresh ─────────────────────────────────────────────────

export async function refreshAccessToken(
  db: DatabaseAdapter,
  rawRefreshToken: string,
  authSecret: string,
): Promise<AuthResult<{ accessToken: string; expiresAt: Date }>> {
  const tokenHash = hashRefreshToken(rawRefreshToken)
  const record = await db.findRefreshToken(tokenHash)
  if (!record) return { ok: false, error: 'token-invalid' }
  if (record.expiresAt < new Date()) {
    await db.deleteRefreshToken(tokenHash)
    return { ok: false, error: 'token-expired' }
  }

  // verify the session still exists and is valid
  const session = await db.findSession(record.sessionId)
  if (!session || session.expiresAt < new Date()) {
    await db.deleteRefreshToken(tokenHash)
    return { ok: false, error: 'token-invalid' }
  }

  const accessToken = createAccessToken(record.userId, record.sessionId, authSecret)
  return { ok: true, data: { accessToken, expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS) } }
}

export async function revokeRefreshToken(
  db: DatabaseAdapter,
  rawRefreshToken: string,
): Promise<void> {
  await db.deleteRefreshToken(hashRefreshToken(rawRefreshToken))
}
// #endif

// #if rbac
// ── RBAC middleware factory ─────────────────────────────────────

/**
 * Creates a route guard that requires one of the given roles.
 *
 * Usage in a route handler:
 *   const user = c.var.user  // from session middleware
 *   const check = requirePermission(user, { roles: ['admin'] })
 *   if (!check.allowed) return c.json({ error: 'forbidden' }, 403)
 */
export function requirePermission(
  user: User,
  opts: { roles?: string[]; action?: Action; resource?: Resource },
): { allowed: boolean } {
  if (!user) return { allowed: false }
  if (opts.roles?.length) {
    if (!requireRole(user, ...opts.roles)) return { allowed: false }
  }
  if (opts.action && opts.resource) {
    if (!hasPermission(user, opts.action, opts.resource)) return { allowed: false }
  }
  return { allowed: true }
}
// #endif

// #if abac
// ── ABAC middleware factory ───────────────────────────────────────

/**
 * Creates a route guard that evaluates ABAC policies.
 *
 * Usage in a route handler:
 *   const check = requireAbac(user, { role: 'admin' }, { type: 'post' }, 'delete')
 *   if (!check.allowed) return c.json({ error: 'forbidden' }, 403)
 */
export function requireAbac(
  user: User,
  subjectAttrs: SubjectAttributes,
  resourceAttrs: ResourceAttributes,
  action: string,
  policies: AbacPolicy[],
  context?: AbacContext,
): AbacResult {
  if (!user) return { allowed: false, reason: 'no-user' }
  return evaluateAbac(policies, { ...subjectAttrs, role: (user as any)['role'] ?? 'user' }, resourceAttrs, action, context)
}
// #endif
