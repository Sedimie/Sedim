import { hashPassword, verifyPassword, needsRehash, rehashPassword } from '../../core/hash-password.js'
import { generateSessionToken, passwordTag, hashSessionToken, generateOtpToken, hashBackupCode, generateBackupCodes } from '../../core/generate-token.js'
import { buildSession, validateSession } from '../../core/session.js'
import { generatePkcePair, buildAuthorizationUrl } from '../../core/pkce.js'
import { generateTotpSecret, verifyTotpCode, buildTotpUri } from '../../core/totp.js'
import { decryptTotpSecret, encryptTotpSecret, readPendingMfa } from '../../core/totp-crypto.js'
import { validateIdToken, extractEmailFromClaims, hasOIDC } from '../../core/oidc.js'
import { accountLimiter, buildAccountKey, buildEmailKey, buildLoginKey, buildSignupKey, buildTotpKey, emailLimiter, loginLimiter, signupLimiter, totpLimiter } from '../../core/rate-limit.js'
import { requireRole, hasPermission, hasMinimumRole, type Action, type Resource } from '../../core/rbac.js'
import { evaluateAbac, type AbacResult, type AbacPolicy, type AbacContext, type SubjectAttributes, type ResourceAttributes } from '../../core/abac.js'
import type { DatabaseAdapter, User } from '../types.js'
import type { Session } from '../../core/session.js'
import type { AuthRules, ResolvedAuthConfig, OAuthProfile, SignupRequest } from './framework-config.js'

// ── Result types ──────────────────────────────────────────────

export type AuthResult<T> =
  | { ok: true; data: T }
  /** `status` is set when one of your rules refused, and then `error` is the rule's own. */
  | { ok: false; error: AuthError | (string & {}); status?: number }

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
  | 'email-invalid'
  | 'password-length'

/** True if every value is a non-empty string. Request bodies are untrusted, so check before use. */
export function isText(...values: unknown[]): boolean {
  return values.every(v => typeof v === 'string' && v !== '')
}

// one address must be one account, however it is typed
/** What the browser gets to see. Your users table may have private columns, so only the fields of auth go out. */
export function publicUser(user: User): Omit<User, 'passwordHash'> {
  const { id, email, emailVerified, failedLoginAttempts, lockedAt, createdAt } = user
  return {
    id,
    email,
    emailVerified,
    failedLoginAttempts,
    lockedAt,
    createdAt,
    // #if rbac | abac
    ...(user.role !== undefined && { role: user.role }),
    // #endif
  }
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase()

export const isEmail = (email: string) => email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)

// #if email-password | magic-link | oauth-*
/** The only place that creates accounts, so your rules cover every way to sign up. */
async function createUserOnce(
  db: DatabaseAdapter,
  passwordHash: string | null,
  signup: SignupRequest,
  rules: AuthRules | undefined,
): Promise<AuthResult<{ user: User; isNew: boolean }>> {
  const refusal = await rules?.beforeSignup?.(signup)
  if (refusal) return { ok: false, ...refusal }
  let user: User
  try {
    user = await db.createUser({ email: signup.email, passwordHash })
  } catch (err) {
    // two requests can both see that an email is free, and the slower one gets the first one's account
    const existing = await db.findUserByEmail(signup.email)
    if (!existing) throw err
    // every hash is unique, so with the same one it is ours, and only the answer of the database was lost
    if (!passwordHash || existing.passwordHash !== passwordHash) return { ok: true, data: { user: existing, isNew: false } }
    user = existing
  }
  await rules?.afterSignup?.(user, signup)
  return { ok: true, data: { user, isNew: true } }
}
// #endif

// #if email-password
// longer ones would only cost the server time
const MAX_PASSWORD_LENGTH = 128

export function isPasswordLength(password: string, rules: AuthRules | undefined): boolean {
  return password.length >= (rules?.minPasswordLength ?? 8) && password.length <= MAX_PASSWORD_LENGTH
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
  rules?: AuthRules,
  input: Record<string, unknown> = {},
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  email = normalizeEmail(email)
  if (!isEmail(email)) return { ok: false, status: 400, error: 'email-invalid' }
  if (!isPasswordLength(password, rules)) return { ok: false, status: 400, error: 'password-length' }
  const limitKey = buildSignupKey(ip, email)
  if (!(await signupLimiter.take(limitKey))) return { ok: false, error: 'rate-limited' }

  const existing = await db.findUserByEmail(email)
  if (existing) {
    return { ok: false, error: 'email-taken' }
  }

  const passwordHash = await hashPassword(password)
  const created = await createUserOnce(db, passwordHash, { email, method: 'password', input }, rules)
  if (!created.ok) return created
  const { user, isNew } = created.data
  if (!isNew) return { ok: false, error: 'email-taken' }

  const token = generateSessionToken(passwordTag(user.passwordHash))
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
  // counted for every address, so this answer does not tell who has an account
  if (!(await accountLimiter.take(buildAccountKey(email)))) return { ok: false, error: 'account-locked' }

  const user = await db.findUserByEmail(email)
  // the lock in the database also holds after a restart. It answers like a wrong password, for the same reason
  const isLocked = user?.lockedAt != null && user.lockedAt.getTime() > Date.now()
  if (!user?.passwordHash || isLocked) {
    decoyHash ??= hashPassword(generateOtpToken())
    await verifyPassword(await decoyHash, password)
    return { ok: false, error: 'invalid-credentials' }
  }

  const valid = await verifyPassword(user.passwordHash, password)
  if (!valid) {
    // a lock that is over starts a new count
    const attempts = (user.lockedAt === null ? user.failedLoginAttempts : 0) + 1
    const updates: Partial<Pick<User, 'failedLoginAttempts' | 'lockedAt'>> = { failedLoginAttempts: attempts, lockedAt: null }
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      updates.lockedAt = new Date(Date.now() + LOCKOUT_DURATION_MS)
    }
    await db.updateUser(user.id, updates)
    return { ok: false, error: 'invalid-credentials' }
  }

  // Correct password: forget the failed attempts
  await loginLimiter.clear(limitKey)
  await accountLimiter.clear(buildAccountKey(email))
  if (user.failedLoginAttempts > 0 || user.lockedAt !== null) {
    await db.updateUser(user.id, { failedLoginAttempts: 0, lockedAt: null })
  }

  // silently rehash if parameters have been upgraded, unless the password was changed meanwhile
  // shortcut: a change between this read and write is lost, needs a conditional update before ARGON2_OPTIONS is raised
  if (needsRehash(user.passwordHash)) {
    const passwordHash = await rehashPassword(user.passwordHash, password)
    if ((await db.findUserById(user.id))?.passwordHash === user.passwordHash) await db.updateUser(user.id, { passwordHash })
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

export async function startSession(db: DatabaseAdapter, user: User): Promise<{ user: User; token: string; session: Session }> {
  const token = generateSessionToken(passwordTag(user.passwordHash))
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
): Promise<{ user: User; session: Session; extended: boolean } | null> {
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
  // tokens from before Sedim 1.1 have no tag
  const tag = rawToken.split('.')[1]
  if (!user || (tag !== undefined && tag !== passwordTag(user.passwordHash))) {
    await db.deleteSession(tokenHash)
    return null
  }

  return { user, session: result.session, extended: result.extended }
}

/**
 * Changes the password. Sessions of the old one stop working with it, because their token carries its tag.
 * Their rows go too, so they are not listed any more and get no notifications.
 * `sessionId` is the one that asked. It goes last, so they are still signed in if the change fails.
 */
export async function replacePassword(
  db: DatabaseAdapter,
  userId: string,
  change: Partial<Pick<User, 'passwordHash' | 'emailVerified' | 'failedLoginAttempts' | 'lockedAt'>>,
  sessionId?: string,
): Promise<User> {
  for (const s of await db.findAllUserSessions(userId)) if (s.id !== sessionId) await db.deleteSessionById(s.id)
  const user = await db.updateUser(userId, change)
  await db.deleteAllUserSessions(userId)
  return user
}

// #if magic-link | oauth-*
/**
 * Call when a sign-in proves the user owns the email address. If the account never proved
 * that before, someone else may have created it, so its password, passkeys, 2FA and sessions are removed.
 * The owner can set a new password with a reset.
 */
async function confirmEmail(db: DatabaseAdapter, user: User): Promise<User> {
  if (user.emailVerified) return user
  await db.deleteTotpCredential(user.id)
  await db.deleteAllBackupCodes(user.id)
  // #if passkeys
  await db.deletePasskeysOf(user.id)
  // #endif
  return replacePassword(db, user.id, { emailVerified: true, passwordHash: null })
}
// #endif

// #if email-password | totp
/** Where the link in the email ends. */
export const AFTER_VERIFY = [
  // #if totp
  '/two-factor',
  // #endif
  '/',
][0]!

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
  if (!(await db.deleteOtpToken(otp.id))) return { ok: false, error: 'token-invalid' }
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
  rules?: AuthRules,
): Promise<AuthResult<{ token: string; userId: string; email: string }>> {
  email = normalizeEmail(email)
  if (!isEmail(email)) return { ok: false, error: 'email-invalid' }
  if (ip && !(await emailLimiter.take(buildEmailKey(email)))) {
    return { ok: false, error: 'rate-limited' }
  }

  let user = await db.findUserByEmail(email)

  // create account if it doesn't exist — magic link is also signup
  if (!user) {
    const created = await createUserOnce(db, null, { email, method: 'magic-link', input: {} }, rules)
    if (!created.ok) return created
    user = created.data.user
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

  return { ok: true, data: { token, userId: user.id, email } }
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

  if (!(await db.deleteOtpToken(otp.id))) return { ok: false, error: 'token-invalid' }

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
    let owner = await db.findUserByEmail(email)
    if (!owner) {
      const created = await createUserOnce(db, null, { email, method: 'oauth', input: {} }, config.rules)
      if (!created.ok) return created
      owner = created.data.user
    }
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
  rules?: AuthRules,
): Promise<AuthResult<{ setupToken: string; secret: string; uri: string }>> {
  if (!user.emailVerified && rules?.confirmEmailBefore2fa) return { ok: false, error: 'email-unverified' }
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
  const stored = backupCodes.map(c => ({ codeHash: hashBackupCode(c), userId, id: crypto.randomUUID(), usedAt: null }))
  await db.createBackupCodes(stored)
  try {
    await db.createTotpCredential({ userId, secret: encryptTotpSecret(secret, authSecret), lastUsedCounter: usedCounter })
  } catch (err) {
    // another tab was faster, and its codes are the ones that count
    if (await db.findTotpCredential(userId)) return { ok: false, error: 'totp-already-enabled' }
    throw err
  }
  await db.deleteAllBackupCodes(userId, stored.map(c => c.id))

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

  return (await db.updateTotpLastUsedCounter(userId, usedCounter)) ? null : 'totp-invalid'
}

async function consumeBackupCode(db: DatabaseAdapter, userId: string, rawCode: string): Promise<AuthError | null> {
  const backupCode = await db.findBackupCode(userId, hashBackupCode(rawCode))
  if (!backupCode || backupCode.usedAt !== null) return 'backup-code-invalid'
  return (await db.markBackupCodeUsed(backupCode.id)) ? null : 'backup-code-invalid'
}

/** The key of the cookie between password and code. A changed password makes the cookie worthless. */
export const pendingMfaKey = (authSecret: string, user: User) => `${authSecret}:${passwordTag(user.passwordHash)}`

/** Who may enter a code now, or null. */
export async function pendingMfaUser(db: DatabaseAdapter, cookie: string | undefined, authSecret: string): Promise<User | null> {
  const user = await db.findUserById(cookie?.split('.').slice(2).join('.') ?? '')
  return user && readPendingMfa(cookie, pendingMfaKey(authSecret, user)) ? user : null
}

export async function completeTotpLogin(
  db: DatabaseAdapter,
  authSecret: string,
  user: User,
  code: string,
  ip?: string,
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  if (ip && !(await totpLimiter.take(buildTotpKey(user.id)))) {
    return { ok: false, error: 'rate-limited' }
  }

  const error = await consumeTotpCode(db, authSecret, user.id, code)
  if (error) return { ok: false, error }

  if (ip) await totpLimiter.clear(buildTotpKey(user.id))
  return { ok: true, data: await startSession(db, user) }
}

export async function verifyBackupCode(
  db: DatabaseAdapter,
  user: User,
  rawCode: string,
): Promise<AuthResult<{ user: User; token: string; session: Session }>> {
  if (!(await totpLimiter.take(buildTotpKey(user.id)))) return { ok: false, error: 'rate-limited' }

  const error = await consumeBackupCode(db, user.id, rawCode)
  if (error) return { ok: false, error }
  await totpLimiter.clear(buildTotpKey(user.id))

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
): Promise<AuthResult<{ token: string; userId: string; email: string }>> {
  email = normalizeEmail(email)
  // always return ok — don't leak whether email exists, or that the inbox hit its limit
  const nothingToSend = { ok: true, data: { token: '', userId: '', email } } as const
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

  return { ok: true, data: { token, userId: user.id, email } }
}

export async function confirmPasswordReset(
  db: DatabaseAdapter,
  token: string,
  newPassword: string,
  rules?: AuthRules,
  ip?: string,
): Promise<AuthResult<{ user: User }>> {
  // checked first, so the link still works for a better password
  if (!isPasswordLength(newPassword, rules)) return { ok: false, error: 'password-length' }
  const tokenHash = hashSessionToken(token)
  const otp = await db.findOtpToken(tokenHash, 'password-reset')

  if (!otp) return { ok: false, error: 'token-invalid' }
  if (otp.expiresAt < new Date()) {
    await db.deleteOtpToken(otp.id)
    return { ok: false, error: 'token-expired' }
  }

  if (!(await db.deleteOtpToken(otp.id))) return { ok: false, error: 'token-invalid' }

  // The first proof of the address. Someone else may have made the account and kept a way in
  if (!(await db.findUserById(otp.userId))?.emailVerified) {
    await db.deleteTotpCredential(otp.userId)
    await db.deleteAllBackupCodes(otp.userId)
    // #if passkeys
    await db.deletePasskeysOf(otp.userId)
    // #endif
  }
  // whoever had the old password, or an older link, is out
  const passwordHash = await hashPassword(newPassword)
  await db.deleteOtpTokensOfType(otp.userId, 'password-reset')
  const user = await replacePassword(db, otp.userId, {
    passwordHash,
    emailVerified: true,
    failedLoginAttempts: 0,
    lockedAt: null,
  })
  await accountLimiter.clear(buildAccountKey(user.email))
  if (ip) await loginLimiter.clear(buildLoginKey(ip, user.email))

  return { ok: true, data: { user } }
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
  return evaluateAbac(policies, { ...subjectAttrs, role: user.role ?? 'user' }, resourceAttrs, action, context)
}
// #endif
