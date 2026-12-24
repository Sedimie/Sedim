import type { Session } from '../core/session'

export interface User {
  id: string
  email: string
  emailVerified: boolean
  passwordHash: string | null
  /** Number of consecutive failed login attempts. Reset to 0 on successful login. */
  failedLoginAttempts: number
  /** If locked, the timestamp when the lock expires. Null if not locked. */
  lockedAt: Date | null
  createdAt: Date
}

export interface OtpToken {
  id: string
  userId: string
  tokenHash: string // SHA-256 hash of the raw token — never store raw
  type: 'password-reset'
  expiresAt: Date
}

export interface TotpCredential {
  userId: string
  secret: string // encrypted, see core/totp-crypto
  lastUsedCounter: number | null
  createdAt: Date
}

// ── DatabaseAdapter ───────────────────────────────────────────
// Methods that "claim", "consume" or "advance" are single statements, so that
// two concurrent requests cannot both succeed.

export interface DatabaseAdapter {
  // invites
  createInvite(codeHash: string, createdBy: string): Promise<void>
  /** Makes `codeHash` the only unused bootstrap invite. A used one stays used. */
  setBootstrapInvite(codeHash: string | null): Promise<void>
  isInviteUnused(codeHash: string): Promise<boolean>
  claimInvite(codeHash: string): Promise<boolean>
  releaseInvite(codeHash: string): Promise<void>

  // users
  /** Returns null if the email is taken. */
  createUser(data: { email: string; passwordHash: string }): Promise<User | null>
  findUserByEmail(email: string): Promise<User | null>
  findUserById(id: string): Promise<User | null>
  recordFailedLogin(id: string, maxAttempts: number, lockedUntil: Date): Promise<void>
  clearFailedLogins(id: string): Promise<void>
  /** Replaces the hash only if it is still `oldHash`. */
  rehashPassword(id: string, oldHash: string, newHash: string): Promise<void>
  /** Sets a new password and lifts any lockout. */
  setPassword(id: string, passwordHash: string): Promise<void>

  // sessions
  createSession(session: Session): Promise<void>
  findSession(tokenHash: string): Promise<Session | null>
  updateSessionExpiry(tokenHash: string, expiresAt: Date): Promise<void>
  deleteSession(tokenHash: string): Promise<void>
  deleteAllUserSessions(userId: string): Promise<void>
  findAllUserSessions(userId: string): Promise<Session[]>

  // otp tokens
  createOtpToken(data: Omit<OtpToken, 'id'>): Promise<void>
  findOtpToken(tokenHash: string, type: OtpToken['type']): Promise<OtpToken | null>
  /** Deletes the token and returns it, or null if someone else got there first. */
  consumeOtpToken(tokenHash: string, type: OtpToken['type']): Promise<OtpToken | null>
  deleteUserOtpTokens(userId: string, type: OtpToken['type']): Promise<void>

  // totp
  /** Stores the secret and backup codes together. Returns false if already set up. */
  createTotp(userId: string, encryptedSecret: string, backupCodeHashes: string[]): Promise<boolean>
  findTotpCredential(userId: string): Promise<TotpCredential | null>
  /** Returns false if this counter, or a later one, was already used. */
  advanceTotpCounter(userId: string, counter: number): Promise<boolean>
  /** Returns false if the code is unknown or already used. */
  consumeBackupCode(userId: string, codeHash: string): Promise<boolean>
}
