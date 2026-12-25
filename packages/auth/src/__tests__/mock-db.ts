import type { BackupCode, TotpCredential } from '../adapters/types.js'
/**
 * Mock DatabaseAdapter for testing.
 * All state lives in plain Maps — no DB required.
 */
export function createMockDb() {
  const totp = new Map<string, TotpCredential>()
  let backupCodes: BackupCode[] = []
  const users = new Map<string, import('../../adapters/types.js').User>()
  const sessions = new Map<string, import('../../adapters/types.js').Session>()
  const otpTokens = new Map<string, import('../../adapters/types.js').OtpToken & { id: string }>()
  const refreshTokens = new Map<string, import('../../adapters/types.js').RefreshToken>()
  let userCounter = 0
  let sessionCounter = 0
  let otpCounter = 0

  return {
    users,
    sessions,
    otpTokens,
    refreshTokens,

    async createUser(data: { email: string; passwordHash: string | null }) {
      if ([...users.values()].some(u => u.email === data.email)) throw new Error('UNIQUE constraint failed: users.email')
      const user: import('../../adapters/types.js').User = {
        id: `user-${++userCounter}`,
        email: data.email,
        emailVerified: false,
        passwordHash: data.passwordHash,
        failedLoginAttempts: 0,
        lockedAt: null,
        createdAt: new Date(),
      }
      users.set(user.id, user)
      return user
    },

    async findUserByEmail(email: string) {
      return [...users.values()].find(u => u.email === email) ?? null
    },

    async findUserById(id: string) {
      return users.get(id) ?? null
    },

    async updateUser(id: string, data: Partial<Pick<import('../../adapters/types.js').User, 'email' | 'emailVerified' | 'passwordHash' | 'failedLoginAttempts' | 'lockedAt'>>) {
      const user = users.get(id)
      if (!user) throw new Error(`User ${id} not found`)
      const updated = { ...user, ...data }
      users.set(id, updated)
      return updated
    },

    async deleteUser(id: string) {
      users.delete(id)
      totp.delete(id)
      backupCodes = backupCodes.filter(c => c.userId !== id)
      for (const map of [sessions, otpTokens, refreshTokens]) {
        for (const [key, row] of map) if (row.userId === id) map.delete(key)
      }
    },

    async createSession(session: import('../../core/session.js').Session) {
      sessions.set(session.id, session)
    },

    async findSession(tokenHash: string) {
      return sessions.get(tokenHash) ?? null
    },

    async findSessionById(sessionId: string) {
      return [...sessions.values()].find(s => s.id === sessionId) ?? null
    },

    async updateSessionExpiry(tokenHash: string, expiresAt: Date) {
      const s = sessions.get(tokenHash)
      if (s) sessions.set(tokenHash, { ...s, expiresAt })
    },

    async deleteSession(tokenHash: string) {
      sessions.delete(tokenHash)
    },

    async deleteSessionById(sessionId: string) {
      const s = [...sessions.values()].find(s => s.id === sessionId)
      if (s) sessions.delete(s.id)
    },

    async deleteAllUserSessions(userId: string) {
      for (const [hash, s] of sessions) {
        if (s.userId === userId) sessions.delete(hash)
      }
    },

    async findAllUserSessions(userId: string) {
      return [...sessions.values()].filter(s => s.userId === userId)
    },

    async createOtpToken(data: Omit<import('../../adapters/types.js').OtpToken, 'id'>) {
      const token: import('../../adapters/types.js').OtpToken & { id: string } = {
        id: `otp-${++otpCounter}`,
        ...data,
      }
      otpTokens.set(token.id, token)
      return token
    },

    async findOtpToken(tokenHash: string, type: import('../../adapters/types.js').OtpToken['type']) {
      return [...otpTokens.values()].find(t => t.tokenHash === tokenHash && t.type === type) ?? null
    },

    async deleteOtpToken(id: string) {
      return otpTokens.delete(id)
    },

    async deleteOtpTokensOfType(userId: string, type: string) {
      for (const t of [...otpTokens.values()]) if (t.userId === userId && t.type === type) otpTokens.delete(t.id)
    },

    async deleteExpiredOtpTokens(_userId: string) {
      // in mock we don't auto-delete
    },

    async createOAuthAccount(_data: import('../../adapters/types.js').OAuthAccount) {
      // no-op for mock
    },

    async findOAuthAccount(_providerId: string, _providerUserId: string) {
      return null
    },

    async createTotpCredential(data: Omit<TotpCredential, 'createdAt'>) {
      const row = { ...data, createdAt: new Date() }
      totp.set(data.userId, row)
      return row
    },
    async findTotpCredential(userId: string) {
      return totp.get(userId) ?? null
    },
    async updateTotpLastUsedCounter(userId: string, lastUsedCounter: number) {
      const credential = totp.get(userId)!
      if (credential.lastUsedCounter !== null && credential.lastUsedCounter >= lastUsedCounter) return false
      totp.set(userId, { ...credential, lastUsedCounter })
      return true
    },
    async deleteTotpCredential(userId: string) {
      totp.delete(userId)
    },
    async createBackupCodes(codes: Omit<BackupCode, 'usedAt'>[]) {
      backupCodes.push(...codes.map(c => ({ ...c, usedAt: null })))
    },
    async findBackupCode(userId: string, codeHash: string) {
      return backupCodes.find(c => c.userId === userId && c.codeHash === codeHash) ?? null
    },
    async markBackupCodeUsed(id: string) {
      const code = backupCodes.find(c => c.id === id)!
      if (code.usedAt) return false
      code.usedAt = new Date()
      return true
    },
    async deleteAllBackupCodes(userId: string) {
      backupCodes = backupCodes.filter(c => c.userId !== userId)
    },

    // teams and passkeys are tested on a real database
    async listTeamMembers() {
      return []
    },
    async deletePasskeysOf() {},

    async createRefreshToken(data: Omit<import('../../adapters/types.js').RefreshToken, 'createdAt'>) {
      const rt: import('../../adapters/types.js').RefreshToken = { ...data, createdAt: new Date() }
      refreshTokens.set(rt.id, rt)
    },

    async findRefreshToken(id: string) {
      return refreshTokens.get(id) ?? null
    },

    async deleteRefreshToken(id: string) {
      refreshTokens.delete(id)
    },

    async deleteExpiredRefreshTokens() {
      const now = new Date()
      for (const [id, rt] of refreshTokens) {
        if (rt.expiresAt < now) refreshTokens.delete(id)
      }
    },
  }
}

export type MockDb = ReturnType<typeof createMockDb>