import { and, eq, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import { backupCodes, invites, otpTokens, sessions, totpCredentials, users } from '../schema'
import type { DatabaseAdapter, OtpToken } from './types'

export function createDrizzleAdapter(db: LibSQLDatabase<Record<string, never>>): DatabaseAdapter {
  const otpMatch = (tokenHash: string, type: OtpToken['type']) =>
    and(eq(otpTokens.tokenHash, tokenHash), eq(otpTokens.type, type))

  return {
    // ── invites ─────────────────────────────────────────────
    async createInvite(codeHash, createdBy) {
      await db.insert(invites).values({ codeHash, createdBy, createdAt: new Date() })
    },
    async setBootstrapInvite(codeHash) {
      const stale = and(isNull(invites.createdBy), isNull(invites.usedAt))
      await db.delete(invites).where(codeHash ? and(stale, ne(invites.codeHash, codeHash)) : stale)
      if (codeHash) {
        await db.insert(invites).values({ codeHash, createdAt: new Date() }).onConflictDoNothing()
      }
    },
    async isInviteUnused(codeHash) {
      const rows = await db.select().from(invites).where(and(eq(invites.codeHash, codeHash), isNull(invites.usedAt)))
      return rows.length > 0
    },
    async claimInvite(codeHash) {
      const rows = await db
        .update(invites)
        .set({ usedAt: new Date() })
        .where(and(eq(invites.codeHash, codeHash), isNull(invites.usedAt)))
        .returning()
      return rows.length > 0
    },
    async releaseInvite(codeHash) {
      await db.update(invites).set({ usedAt: null }).where(eq(invites.codeHash, codeHash))
    },

    // ── users ───────────────────────────────────────────────
    async createUser(data) {
      const rows = await db
        .insert(users)
        .values({ id: crypto.randomUUID(), ...data, createdAt: new Date() })
        .onConflictDoNothing()
        .returning()
      return rows[0] ?? null
    },
    async findUserByEmail(email) {
      const rows = await db.select().from(users).where(eq(users.email, email))
      return rows[0] ?? null
    },
    async findUserById(id) {
      const rows = await db.select().from(users).where(eq(users.id, id))
      return rows[0] ?? null
    },
    async recordFailedLogin(id, maxAttempts, lockedUntil) {
      await db
        .update(users)
        .set({
          failedLoginAttempts: sql`${users.failedLoginAttempts} + 1`,
          lockedAt: sql`case when ${users.failedLoginAttempts} + 1 >= ${maxAttempts} then ${lockedUntil.getTime()} else ${users.lockedAt} end`,
        })
        .where(eq(users.id, id))
    },
    async clearFailedLogins(id) {
      await db.update(users).set({ failedLoginAttempts: 0, lockedAt: null }).where(eq(users.id, id))
    },
    async rehashPassword(id, oldHash, newHash) {
      await db.update(users).set({ passwordHash: newHash }).where(and(eq(users.id, id), eq(users.passwordHash, oldHash)))
    },
    async setPassword(id, passwordHash) {
      await db.update(users).set({ passwordHash, failedLoginAttempts: 0, lockedAt: null }).where(eq(users.id, id))
    },

    // ── sessions ────────────────────────────────────────────
    async createSession(session) {
      await db.insert(sessions).values(session)
    },
    async findSession(tokenHash) {
      const rows = await db.select().from(sessions).where(eq(sessions.id, tokenHash))
      return rows[0] ?? null
    },
    async updateSessionExpiry(tokenHash, expiresAt) {
      await db.update(sessions).set({ expiresAt }).where(eq(sessions.id, tokenHash))
    },
    async deleteSession(tokenHash) {
      await db.delete(sessions).where(eq(sessions.id, tokenHash))
    },
    async deleteAllUserSessions(userId) {
      await db.delete(sessions).where(eq(sessions.userId, userId))
    },
    async findAllUserSessions(userId) {
      return db.select().from(sessions).where(eq(sessions.userId, userId))
    },

    // ── otp tokens ──────────────────────────────────────────
    async createOtpToken(data) {
      await db.insert(otpTokens).values({ id: crypto.randomUUID(), ...data })
    },
    async findOtpToken(tokenHash, type) {
      const rows = await db.select().from(otpTokens).where(otpMatch(tokenHash, type))
      return (rows[0] as OtpToken | undefined) ?? null
    },
    async consumeOtpToken(tokenHash, type) {
      const rows = await db.delete(otpTokens).where(otpMatch(tokenHash, type)).returning()
      return (rows[0] as OtpToken | undefined) ?? null
    },
    async deleteUserOtpTokens(userId, type) {
      await db.delete(otpTokens).where(and(eq(otpTokens.userId, userId), eq(otpTokens.type, type)))
    },

    // ── totp ────────────────────────────────────────────────
    async createTotp(userId, encryptedSecret, backupCodeHashes) {
      // a batch is one transaction, and the insert of the secret fails it if one exists
      const existing = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
      if (existing.length > 0) return false
      try {
        await db.batch([
          db.insert(totpCredentials).values({ userId, secret: encryptedSecret, createdAt: new Date() }),
          db.insert(backupCodes).values(backupCodeHashes.map(codeHash => ({ id: crypto.randomUUID(), userId, codeHash }))),
        ])
      } catch (error) {
        // lost a race with another setup request
        const rows = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
        if (rows.length > 0) return false
        throw error
      }
      return true
    },
    async findTotpCredential(userId) {
      const rows = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
      return rows[0] ?? null
    },
    async advanceTotpCounter(userId, counter) {
      const rows = await db
        .update(totpCredentials)
        .set({ lastUsedCounter: counter })
        .where(and(
          eq(totpCredentials.userId, userId),
          or(isNull(totpCredentials.lastUsedCounter), lt(totpCredentials.lastUsedCounter, counter)),
        ))
        .returning()
      return rows.length > 0
    },
    async consumeBackupCode(userId, codeHash) {
      const rows = await db
        .update(backupCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(backupCodes.userId, userId), eq(backupCodes.codeHash, codeHash), isNull(backupCodes.usedAt)))
        .returning()
      return rows.length > 0
    },
  }
}
