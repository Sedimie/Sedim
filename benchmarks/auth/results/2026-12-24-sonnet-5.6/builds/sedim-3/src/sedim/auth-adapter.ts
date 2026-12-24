// src/sedim/auth-adapter.ts
// ── Auth database adapter ─────────────────────────────────────
// Wires your Drizzle db instance to the auth module.

import { db } from '../db/index'
import { eq, and, lt, lte, gt, ne, isNull, or, sql } from 'drizzle-orm'
import { createDrizzleAdapter } from './auth/adapters/drizzle'
import type { AppDatabaseAdapter } from './auth/adapters/types'
import { authSchema } from './auth/schema'

const { users, invites, otpTokens, totpCredentials, backupCodes } = authSchema

export const dbAdapter: AppDatabaseAdapter = {
  ...createDrizzleAdapter(db, authSchema, eq, and, lt),

  async createInvite(codeHash, createdBy) {
    await db.insert(invites).values({ codeHash, createdBy, createdAt: new Date() }).onConflictDoNothing()
  },

  async isInviteUnused(codeHash) {
    const rows = await db.select().from(invites).where(and(eq(invites.codeHash, codeHash), isNull(invites.usedAt)))
    return rows.length > 0
  },

  async claimInvite(codeHash) {
    const rows = await db.update(invites).set({ usedAt: new Date() })
      .where(and(eq(invites.codeHash, codeHash), isNull(invites.usedAt)))
      .returning()
    return rows.length > 0
  },

  async releaseInvite(codeHash) {
    await db.update(invites).set({ usedAt: null }).where(eq(invites.codeHash, codeHash))
  },

  async deleteStaleBootstrapInvites(currentCodeHash) {
    await db.delete(invites).where(
      and(isNull(invites.createdBy), isNull(invites.usedAt), ne(invites.codeHash, currentCodeHash)),
    )
  },

  async clearExpiredLock(userId) {
    await db.update(users).set({ failedLoginAttempts: 0, lockedAt: null })
      .where(and(eq(users.id, userId), lte(users.lockedAt, new Date())))
  },

  async countLoginAttempt(userId) {
    const rows = await db.update(users)
      .set({ failedLoginAttempts: sql`${users.failedLoginAttempts} + 1` })
      .where(eq(users.id, userId))
      .returning({ attempts: users.failedLoginAttempts })
    return rows[0]?.attempts ?? 0
  },

  async consumeOtpToken(tokenHash, type) {
    const rows = await db.delete(otpTokens)
      .where(and(eq(otpTokens.tokenHash, tokenHash), eq(otpTokens.type, type), gt(otpTokens.expiresAt, new Date())))
      .returning({ userId: otpTokens.userId })
    return rows[0]?.userId ?? null
  },

  async deleteUserOtpTokens(userId, type) {
    await db.delete(otpTokens).where(and(eq(otpTokens.userId, userId), eq(otpTokens.type, type)))
  },

  async enableTotp(userId, encryptedSecret, codeHashes) {
    try {
      await db.batch([
        db.insert(totpCredentials).values({ userId, secret: encryptedSecret, lastUsedCounter: null, createdAt: new Date() }),
        db.insert(backupCodes).values(codeHashes.map(codeHash => ({ id: crypto.randomUUID(), userId, codeHash, usedAt: null }))),
      ])
      return true
    } catch (error) {
      const existing = await db.select().from(totpCredentials).where(eq(totpCredentials.userId, userId))
      if (existing.length > 0) return false
      throw error
    }
  },

  async claimTotpCounter(userId, counter) {
    const rows = await db.update(totpCredentials).set({ lastUsedCounter: counter })
      .where(and(
        eq(totpCredentials.userId, userId),
        or(isNull(totpCredentials.lastUsedCounter), lt(totpCredentials.lastUsedCounter, counter)),
      ))
      .returning()
    return rows.length > 0
  },

  async useBackupCode(userId, codeHash) {
    const rows = await db.update(backupCodes).set({ usedAt: new Date() })
      .where(and(eq(backupCodes.userId, userId), eq(backupCodes.codeHash, codeHash), isNull(backupCodes.usedAt)))
      .returning()
    return rows.length > 0
  },
}
