import { and as allOf, eq as equals, isNull, lt as lessThan, or, sql } from 'drizzle-orm'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import { backupCodes, invites, otpTokens, totpCredentials, users } from '../schema'
import type { Session } from '../core/session'
import type { DatabaseAdapter, User, OtpToken, OAuthAccount, TotpCredential, BackupCode, RefreshToken } from './types'

// ── Schema shape the adapter expects ─────────────────────────
// The user owns their Drizzle schema. This adapter accepts the table
// references as constructor arguments rather than importing them directly.
// The tables must have the columns defined in AuthDrizzleSchema below.
//
// In the user's project, after stamping:
//   import { createDrizzleAdapter } from './auth/adapters/drizzle'
//   import * as schema from './db/schema/auth'
//   import { db } from './db'
//
//   export const dbAdapter = createDrizzleAdapter(db, schema)

// Column shape contracts — what each table must expose.
// These are structural types, not imports, so they work with any Drizzle table.

export interface AuthDrizzleSchema {
  users: DrizzleTable<{
    id: string
    email: string
    emailVerified: boolean
    passwordHash: string | null
    failedLoginAttempts: number
    lockedAt: Date | null
    createdAt: Date
  }>
  sessions: DrizzleTable<{
    id: string
    userId: string
    expiresAt: Date
    fresh: boolean
    createdAt: Date
  }>
  otpTokens: DrizzleTable<{
    id: string
    userId: string
    tokenHash: string
    type: string
    expiresAt: Date
  }>
  oauthAccounts: DrizzleTable<{
    providerId: string
    providerUserId: string
    userId: string
  }>
  totpCredentials: DrizzleTable<{
    userId: string
    secret: string
    lastUsedCounter: number | null
    createdAt: Date
  }>
  backupCodes: DrizzleTable<{
    id: string
    userId: string
    codeHash: string
    usedAt: Date | null
  }>
  refreshTokens: DrizzleTable<{
    id: string
    userId: string
    sessionId: string
    expiresAt: Date
    createdAt: Date
  }>
}

// Minimal Drizzle table interface — accepts any Drizzle table regardless of dialect.
// The index signature makes it compatible with PgTableWithColumns, MySqlTable, etc.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DrizzleTable<_TShape> = Record<string, any>

// Drizzle db client interface — the subset of methods we use
interface DrizzleDb {
  select(): DrizzleSelectBuilder
  insert(table: unknown): DrizzleInsertBuilder
  update(table: unknown): DrizzleUpdateBuilder
  delete(table: unknown): DrizzleDeleteBuilder
}

interface DrizzleSelectBuilder {
  from(table: unknown): DrizzleSelectFromBuilder
}
interface DrizzleSelectFromBuilder {
  where(condition: unknown): Promise<unknown[]>
}
interface DrizzleInsertBuilder {
  values(data: unknown): { returning(): Promise<unknown[]> }
}
interface DrizzleUpdateBuilder {
  // Promise<unknown> (not Promise<void>) so drivers whose terminal operations resolve to
  // a query-result object (e.g. Neon's NeonHttpQueryResult) stay assignable. The adapter
  // discards these results.
  set(data: unknown): { where(condition: unknown): Promise<unknown> }
}
interface DrizzleDeleteBuilder {
  where(condition: unknown): Promise<unknown>
}
interface DrizzleGtBuilder {
  where(condition: unknown): Promise<unknown>
}

// ── Factory ───────────────────────────────────────────────────

/**
 * Creates a DatabaseAdapter backed by Drizzle ORM.
 *
 * @param db     - Your Drizzle database instance
 * @param schema - Your auth schema tables (users, sessions, etc.)
 * @param eq     - Drizzle's eq() operator, imported from 'drizzle-orm'
 * @param and    - Drizzle's and() operator, imported from 'drizzle-orm'
 * @param lt     - Drizzle's lt() operator, imported from 'drizzle-orm'
 *
 * Example:
 *   import { eq, and, lt } from 'drizzle-orm'
 *   import { db } from './db'
 *   import * as schema from './db/schema/auth'
 *   export const dbAdapter = createDrizzleAdapter(db, schema, eq, and, lt)
 */
export function createDrizzleAdapter(
  db: DrizzleDb,
  schema: AuthDrizzleSchema,
  // Typed loosely so Drizzle's real operator signatures (which take SQLWrapper, not
  // unknown) stay assignable when passed in — strictFunctionTypes rejects the narrower
  // `unknown`-param form. The adapter only forwards these straight back to Drizzle.
  eq: (...args: any[]) => unknown,
  and: (...args: any[]) => unknown,
  lt: (...args: any[]) => unknown,
): DatabaseAdapter {
  // the single-use operations need conditional writes with returning()
  const sqlite = db as unknown as LibSQLDatabase

  return {
    // ── single-use and counters ─────────────────────────────

    async consumeOtpToken(tokenHash, type) {
      const rows = await sqlite
        .delete(otpTokens)
        .where(allOf(equals(otpTokens.tokenHash, tokenHash), equals(otpTokens.type, type)))
        .returning()
      return (rows[0] as OtpToken | undefined) ?? null
    },

    async deleteAllUserOtpTokens(userId) {
      await sqlite.delete(otpTokens).where(equals(otpTokens.userId, userId))
    },

    async recordFailedLogin(userId, maxAttempts, lockMs) {
      const now = Date.now()
      // an expired lock starts a new count
      const attempts = sql`(case when ${users.lockedAt} <= ${now} then 1 else ${users.failedLoginAttempts} + 1 end)`
      await sqlite
        .update(users)
        .set({
          failedLoginAttempts: attempts,
          lockedAt: sql`(case when ${attempts} >= ${maxAttempts} then ${now + lockMs} else null end)`,
        })
        .where(equals(users.id, userId))
    },

    async createInvite(codeHash) {
      await sqlite.insert(invites).values({ codeHash, createdAt: new Date() }).onConflictDoNothing()
    },

    async findUnusedInvite(codeHash) {
      const rows = await sqlite
        .select()
        .from(invites)
        .where(allOf(equals(invites.codeHash, codeHash), isNull(invites.usedBy)))
      return rows.length > 0
    },

    async claimInvite(codeHash, usedBy) {
      const rows = await sqlite
        .update(invites)
        .set({ usedBy })
        .where(allOf(equals(invites.codeHash, codeHash), isNull(invites.usedBy)))
        .returning()
      return rows.length > 0
    },

    async releaseInvite(codeHash, usedBy) {
      await sqlite
        .update(invites)
        .set({ usedBy: null })
        .where(allOf(equals(invites.codeHash, codeHash), equals(invites.usedBy, usedBy)))
    },

    async claimTotpCounter(userId, counter) {
      const unused = or(isNull(totpCredentials.lastUsedCounter), lessThan(totpCredentials.lastUsedCounter, counter))
      const rows = await sqlite
        .update(totpCredentials)
        .set({ lastUsedCounter: counter })
        .where(allOf(equals(totpCredentials.userId, userId), unused))
        .returning()
      return rows.length > 0
    },

    async claimBackupCode(userId, codeHash) {
      const rows = await sqlite
        .update(backupCodes)
        .set({ usedAt: new Date() })
        .where(
          allOf(equals(backupCodes.userId, userId), equals(backupCodes.codeHash, codeHash), isNull(backupCodes.usedAt)),
        )
        .returning()
      return rows.length > 0
    },

    // ── users ───────────────────────────────────────────────

    async createUser(data) {
      const id = crypto.randomUUID()
      const rows = await db
        .insert(schema.users)
        .values({ id, ...data, emailVerified: false, failedLoginAttempts: 0, lockedAt: null, createdAt: new Date() })
        .returning()
      return rows[0] as User
    },

    async findUserByEmail(email) {
      const rows = await db.select().from(schema.users).where(eq(schema.users['email'], email))
      return (rows[0] as User) ?? null
    },

    async findUserById(id) {
      const rows = await db.select().from(schema.users).where(eq(schema.users['id'], id))
      return (rows[0] as User) ?? null
    },

    async updateUser(id, data) {
      await db.update(schema.users).set(data).where(eq(schema.users['id'], id))
      const rows = await db.select().from(schema.users).where(eq(schema.users['id'], id))
      return rows[0] as User
    },

    // ── sessions ────────────────────────────────────────────

    async createSession(session) {
      await db.insert(schema.sessions).values(session).returning()
    },

    async findSession(tokenHash) {
      const rows = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions['id'], tokenHash))
      return (rows[0] as Session) ?? null
    },

    async findSessionById(sessionId) {
      const rows = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions['id'], sessionId))
      return (rows[0] as Session) ?? null
    },

    async updateSessionExpiry(tokenHash, expiresAt) {
      await db
        .update(schema.sessions)
        .set({ expiresAt })
        .where(eq(schema.sessions['id'], tokenHash))
    },

    async deleteSession(tokenHash) {
      await db.delete(schema.sessions).where(eq(schema.sessions['id'], tokenHash))
    },

    async deleteSessionById(sessionId) {
      await db.delete(schema.sessions).where(eq(schema.sessions['id'], sessionId))
    },

    async deleteAllUserSessions(userId) {
      await db.delete(schema.sessions).where(eq(schema.sessions['userId'], userId))
    },

    async findAllUserSessions(userId) {
      const rows = await db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions['userId'], userId))
      return rows as Session[]
    },

    // ── otp tokens ──────────────────────────────────────────

    async createOtpToken(data) {
      const id = crypto.randomUUID()
      const rows = await db.insert(schema.otpTokens).values({ id, ...data }).returning()
      return rows[0] as OtpToken
    },

    async findOtpToken(tokenHash, type) {
      const rows = await db
        .select()
        .from(schema.otpTokens)
        .where(and(eq(schema.otpTokens['tokenHash'], tokenHash), eq(schema.otpTokens['type'], type)))
      return (rows[0] as OtpToken) ?? null
    },

    async deleteOtpToken(id) {
      await db.delete(schema.otpTokens).where(eq(schema.otpTokens['id'], id))
    },

    async deleteExpiredOtpTokens(userId) {
      await db.delete(schema.otpTokens).where(
        and(
          eq(schema.otpTokens['userId'], userId),
          lt(schema.otpTokens['expiresAt'], new Date())
        )
      )
    },

    // ── oauth accounts ──────────────────────────────────────

    async createOAuthAccount(data) {
      await db.insert(schema.oauthAccounts).values(data).returning()
    },

    async findOAuthAccount(providerId, providerUserId) {
      const rows = await db
        .select()
        .from(schema.oauthAccounts)
        .where(
          and(
            eq(schema.oauthAccounts['providerId'], providerId),
            eq(schema.oauthAccounts['providerUserId'], providerUserId),
          ),
        )
      return (rows[0] as OAuthAccount) ?? null
    },

    // ── totp ────────────────────────────────────────────────

    async createTotpCredential(data) {
      const rows = await db
        .insert(schema.totpCredentials)
        .values({ ...data, createdAt: new Date() })
        .returning()
      return rows[0] as TotpCredential
    },

    async findTotpCredential(userId) {
      const rows = await db
        .select()
        .from(schema.totpCredentials)
        .where(eq(schema.totpCredentials['userId'], userId))
      return (rows[0] as TotpCredential) ?? null
    },

    async updateTotpLastUsedCounter(userId, counter) {
      await db
        .update(schema.totpCredentials)
        .set({ lastUsedCounter: counter })
        .where(eq(schema.totpCredentials['userId'], userId))
    },

    async deleteTotpCredential(userId) {
      await db.delete(schema.totpCredentials).where(eq(schema.totpCredentials['userId'], userId))
    },

    // ── backup codes ────────────────────────────────────────

    async createBackupCodes(codes) {
      await db.insert(schema.backupCodes).values(codes).returning()
    },

    async findBackupCode(userId, codeHash) {
      const rows = await db
        .select()
        .from(schema.backupCodes)
        .where(
          and(
            eq(schema.backupCodes['userId'], userId),
            eq(schema.backupCodes['codeHash'], codeHash),
          ),
        )
      return (rows[0] as BackupCode) ?? null
    },

    async markBackupCodeUsed(id) {
      await db
        .update(schema.backupCodes)
        .set({ usedAt: new Date() })
        .where(eq(schema.backupCodes['id'], id))
    },

    async deleteAllBackupCodes(userId) {
      await db.delete(schema.backupCodes).where(eq(schema.backupCodes['userId'], userId))
    },

    // ── refresh tokens ───────────────────────────────────────

    async createRefreshToken(data) {
      await db.insert(schema.refreshTokens).values(data).returning()
    },

    async findRefreshToken(id) {
      const rows = await db
        .select()
        .from(schema.refreshTokens)
        .where(eq(schema.refreshTokens['id'], id))
      return (rows[0] as RefreshToken) ?? null
    },

    async deleteRefreshToken(id) {
      await db.delete(schema.refreshTokens).where(eq(schema.refreshTokens['id'], id))
    },

    async deleteExpiredRefreshTokens() {
      await db.delete(schema.refreshTokens).where(
        lt(schema.refreshTokens['expiresAt'], new Date())
      )
    },
  }
}
