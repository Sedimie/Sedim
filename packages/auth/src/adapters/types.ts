import type { Session } from '../core/session.js'

// ── User ──────────────────────────────────────────────────────

export interface User {
  id: string
  email: string
  emailVerified: boolean
  passwordHash: string | null // null for OAuth-only accounts
  /** Number of consecutive failed login attempts. Reset to 0 on successful login. */
  failedLoginAttempts: number
  /** If locked, the timestamp when the lock expires. Null if not locked. */
  lockedAt: Date | null
  createdAt: Date
  // #if rbac | abac
  /** 'user' for everyone who signs up. Only your own code changes it, never a request. */
  role?: string
  // #endif
}

// ── OTP tokens (magic links, email verification, password reset) ──

export interface OtpToken {
  id: string
  userId: string
  tokenHash: string // SHA-256 hash of the raw token — never store raw
  type: 'magic-link' | 'email-verification' | 'password-reset' | 'email-change'
  expiresAt: Date
}

// ── OAuth accounts ────────────────────────────────────────────

export interface OAuthAccount {
  providerId: string // e.g. 'google', 'github'
  providerUserId: string // the user's ID on the provider side
  userId: string // foreign key to users table
}

// ── TOTP credentials ──────────────────────────────────────────

export interface TotpCredential {
  userId: string
  secret: string // base32-encoded secret — encrypt at rest in production
  lastUsedCounter: number | null
  createdAt: Date
}

// ── Backup codes ──────────────────────────────────────────────

export interface BackupCode {
  id: string
  userId: string
  codeHash: string // SHA-256 hash of the raw code
  usedAt: Date | null
}

// #if teams
// ── Teams ─────────────────────────────────────────────────────

export type TeamRole = 'owner' | 'admin' | 'member'

export interface Team {
  id: string
  name: string
  ownerId: string
  createdAt: Date
}

export interface TeamMember {
  teamId: string
  userId: string
  /** For the owner, what they are after handing the team over. */
  role: 'admin' | 'member'
  joinedAt: Date
}

export interface TeamInvite {
  id: string
  teamId: string
  email: string
  role: TeamMember['role']
  tokenHash: string
  expiresAt: Date
}

// #endif
// #if passkeys
// ── Passkeys ──────────────────────────────────────────────────

export interface Passkey {
  id: string // chosen by the device, base64url
  userId: string
  publicKey: string // base64url
  /** Goes up with each use on some devices. If it goes back, the key was copied. */
  counter: number
  name: string
  createdAt: Date
}

// #endif
// ── DatabaseAdapter ───────────────────────────────────────────
// The contract every ORM adapter must implement.
// The core never imports Drizzle, Prisma, or any DB client directly —
// it receives this interface and calls through it.

export interface DatabaseAdapter {
  // users
  createUser(data: { email: string; passwordHash: string | null }): Promise<User>
  findUserByEmail(email: string): Promise<User | null>
  findUserById(id: string): Promise<User | null>
  updateUser(id: string, data: Partial<Pick<User, 'email' | 'emailVerified' | 'passwordHash' | 'failedLoginAttempts' | 'lockedAt'>>): Promise<User>
  /** Deletes the account and everything auth stores about it. */
  deleteUser(id: string): Promise<void>

  // sessions
  createSession(session: Session): Promise<void>
  findSession(tokenHash: string): Promise<Session | null>
  /** Find a session by its own ID (used for single-session revocation). */
  findSessionById(sessionId: string): Promise<Session | null>
  updateSessionExpiry(tokenHash: string, expiresAt: Date): Promise<void>
  deleteSession(tokenHash: string): Promise<void>
  deleteSessionById(sessionId: string): Promise<void>
  deleteAllUserSessions(userId: string): Promise<void>
  /** Returns all sessions for a user (for session list / revocation UI). */
  findAllUserSessions(userId: string): Promise<Session[]>

  // otp tokens
  createOtpToken(data: Omit<OtpToken, 'id'>): Promise<OtpToken>
  findOtpToken(tokenHash: string, type: OtpToken['type']): Promise<OtpToken | null>
  /** Returns true for the one caller that deleted it, so a token cannot be used twice at the same moment. */
  deleteOtpToken(id: string): Promise<boolean>
  deleteOtpTokensOfType(userId: string, type: OtpToken['type']): Promise<void>
  deleteExpiredOtpTokens(userId: string): Promise<void>

  // oauth accounts
  createOAuthAccount(data: OAuthAccount): Promise<void>
  findOAuthAccount(providerId: string, providerUserId: string): Promise<OAuthAccount | null>

  // totp
  createTotpCredential(data: Omit<TotpCredential, 'createdAt'>): Promise<TotpCredential>
  findTotpCredential(userId: string): Promise<TotpCredential | null>
  /** Returns false if this counter or a later one was used already. */
  updateTotpLastUsedCounter(userId: string, counter: number): Promise<boolean>
  deleteTotpCredential(userId: string): Promise<void>

  // backup codes
  createBackupCodes(codes: Omit<BackupCode, 'usedAt'>[]): Promise<void>
  findBackupCode(userId: string, codeHash: string): Promise<BackupCode | null>
  /** Returns false if it was used already. */
  markBackupCodeUsed(id: string): Promise<boolean>
  deleteAllBackupCodes(userId: string, exceptIds?: string[]): Promise<void>

  // #if teams

  // teams
  createTeam(team: Team, member: TeamMember): Promise<void>
  findTeams(by: string[] | { ownerId: string }): Promise<Team[]>
  renameTeam(id: string, name: string): Promise<void>
  /** With its members and invitations. */
  deleteTeam(id: string): Promise<void>
  findTeamMember(teamId: string, userId: string): Promise<TeamMember | null>
  listTeamMembers(by: { teamId: string } | { userId: string }): Promise<TeamMember[]>
  /** Returns false if the invitation is gone. Does nothing if they are a member already. */
  addTeamMember(member: TeamMember, inviteId: string): Promise<boolean>
  /** Returns false if they are not a member any more. */
  setTeamRole(teamId: string, userId: string, role: TeamMember['role']): Promise<boolean>
  /** Returns false if `from` is not the owner any more. */
  setTeamOwner(teamId: string, from: string, to: string): Promise<boolean>
  removeTeamMember(teamId: string, userId: string): Promise<void>
  createTeamInvite(invite: TeamInvite): Promise<void>
  findTeamInvite(by: { id: string } | { tokenHash: string }): Promise<TeamInvite | null>
  listTeamInvites(teamId: string): Promise<TeamInvite[]>
  /** Returns true for the one caller that deleted it. */
  deleteTeamInvite(id: string): Promise<boolean>
  // #endif
  // #if passkeys

  // passkeys
  createPasskey(passkey: Passkey): Promise<void>
  findPasskey(id: string): Promise<Passkey | null>
  listPasskeys(userId: string): Promise<Passkey[]>
  setPasskeyCounter(id: string, counter: number): Promise<void>
  deletePasskey(id: string): Promise<void>
  deletePasskeysOf(userId: string): Promise<void>
  // #endif
}

// ── SessionTransport ──────────────────────────────────────────
// How the session token moves between server and client.
// Kept separate from DatabaseAdapter because it's framework-specific —
// Express, Next.js, and Hono all set cookies differently.
// Framework adapters implement this alongside their route handlers.

export interface SessionTransport {
  setSessionCookie(token: string, expiresAt: Date): void
  getSessionCookie(): string | null
  clearSessionCookie(): void
}
