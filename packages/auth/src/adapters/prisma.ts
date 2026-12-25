import type { Session } from '../core/session.js'
import type { DatabaseAdapter, User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './types.js'
// #if teams
import type { Team, TeamInvite, TeamMember } from './types.js'
// #endif
// #if passkeys
import type { Passkey } from './types.js'
// #endif

// ── Prisma client interface ───────────────────────────────────
// We type only the models we use so this adapter doesn't need to
// import @prisma/client directly — the user passes their own instance.
//
// In the user's project, after stamping:
//   import { createPrismaAdapter } from './auth/adapters/prisma'
//   import { prisma } from './db'
//   export const dbAdapter = createPrismaAdapter(prisma)

interface PrismaClient {
  // #if teams
  $transaction(writes: Promise<unknown>[]): Promise<unknown>
  // #endif
  user: PrismaModel<User, { id: string } | { email: string }, { id: string }, Partial<User>>
  session: PrismaModel<Session, { id: string }, { id?: string; userId?: string }, { expiresAt: Date }>
  otpToken: PrismaModel<OtpToken, { id: string }, { id?: string; userId?: string; tokenHash?: string; type?: string; expiresAt?: { lt: Date } }, { expiresAt: Date }>
  oAuthAccount: PrismaModel<OAuthAccount, { providerId_providerUserId: { providerId: string; providerUserId: string } }, { userId: string }, { userId: string }>
  totpCredential: PrismaModel<TotpCredential, { userId: string }, { userId: string; OR?: { lastUsedCounter: null | { lt: number } }[] }, { lastUsedCounter: number }>
  backupCode: PrismaModel<BackupCode, { id: string }, { id?: string | { notIn: string[] }; userId?: string; codeHash?: string; usedAt?: null }, { usedAt: Date }>
  // #if teams
  team: PrismaModel<Team, { id: string }, { id?: string | { in: string[] }; ownerId?: string }, { name?: string; ownerId?: string }>
  teamMember: PrismaModel<TeamMember, { teamId_userId: { teamId: string; userId: string } }, { teamId?: string; userId?: string; role?: string }, { role: string }>
  teamInvite: PrismaModel<TeamInvite, { id: string } | { tokenHash: string }, { id?: string; teamId?: string }, { teamId: string }>
  // #endif
  // #if passkeys
  passkey: PrismaModel<Passkey, { id: string }, { id?: string; userId?: string }, { counter: number }>
  // #endif
}

// No plain delete: deleting a row that is already gone must not throw, so deleteMany is used.
interface PrismaModel<TRow, TUnique, TWhere, TUpdate> {
  create(args: { data: TRow }): Promise<unknown>
  createMany(args: { data: TRow[] }): Promise<unknown>
  findUnique(args: { where: TUnique }): Promise<unknown>
  findFirst(args: { where: TWhere }): Promise<unknown>
  findMany(args: { where: TWhere }): Promise<unknown>
  update(args: { where: TUnique; data: TUpdate }): Promise<unknown>
  upsert(args: { where: TUnique; create: TRow; update: Partial<TUpdate> }): Promise<unknown>
  updateMany(args: { where: TWhere; data: TUpdate }): Promise<{ count: number }>
  deleteMany(args: { where: TWhere }): Promise<{ count: number }>
}

// ── Factory ───────────────────────────────────────────────────

/**
 * Creates a DatabaseAdapter backed by Prisma.
 *
 * @param prisma - Your Prisma client instance
 *
 * Example:
 *   import { createPrismaAdapter } from './auth/adapters/prisma'
 *   import { prisma } from './db'
 *   export const dbAdapter = createPrismaAdapter(prisma)
 */
export function createPrismaAdapter(prisma: PrismaClient): DatabaseAdapter {
  return {
    // ── users ───────────────────────────────────────────────

    async createUser(data) {
      return prisma.user.create({
        data: { id: crypto.randomUUID(), ...data, emailVerified: false, failedLoginAttempts: 0, lockedAt: null, createdAt: new Date() },
      }) as Promise<User>
    },

    async findUserByEmail(email) {
      const user = (await prisma.user.findUnique({ where: { email } })) as User | null
      // MySQL also finds "jose@" for "josé@", which is someone else
      return user?.email.toLowerCase() === email.toLowerCase() ? user : null
    },

    async findUserById(id) {
      return (prisma.user.findUnique({ where: { id } }) as Promise<User | null>)
    },

    async updateUser(id, data) {
      return prisma.user.update({ where: { id }, data }) as Promise<User>
    },

    // the other models follow through onDelete: Cascade
    async deleteUser(id) {
      await prisma.user.deleteMany({ where: { id } })
    },

    // ── sessions ────────────────────────────────────────────

    async createSession(session) {
      await prisma.session.create({ data: session })
    },

    async findSession(tokenHash) {
      return (prisma.session.findUnique({ where: { id: tokenHash } }) as Promise<Session | null>)
    },

    async findSessionById(sessionId) {
      return (prisma.session.findUnique({ where: { id: sessionId } }) as Promise<Session | null>)
    },

    async updateSessionExpiry(tokenHash, expiresAt) {
      await prisma.session.update({ where: { id: tokenHash }, data: { expiresAt } })
    },

    async deleteSession(tokenHash) {
      await prisma.session.deleteMany({ where: { id: tokenHash } })
    },

    async deleteSessionById(sessionId) {
      await prisma.session.deleteMany({ where: { id: sessionId } })
    },

    async deleteAllUserSessions(userId) {
      await prisma.session.deleteMany({ where: { userId } })
    },

    async findAllUserSessions(userId) {
      return (prisma.session.findMany({ where: { userId } }) as Promise<Session[]>)
    },

    // ── otp tokens ──────────────────────────────────────────

    async createOtpToken(data) {
      return prisma.otpToken.create({
        data: { id: crypto.randomUUID(), ...data },
      }) as Promise<OtpToken>
    },

    async findOtpToken(tokenHash, type) {
      return (prisma.otpToken.findFirst({
        where: { tokenHash, type },
      }) as Promise<OtpToken | null>)
    },

    async deleteOtpToken(id) {
      return (await prisma.otpToken.deleteMany({ where: { id } })).count > 0
    },

    async deleteOtpTokensOfType(userId, type) {
      await prisma.otpToken.deleteMany({ where: { userId, type } })
    },

    async deleteExpiredOtpTokens(userId) {
      await prisma.otpToken.deleteMany({ where: { userId, expiresAt: { lt: new Date() } } })
    },

    // ── oauth accounts ──────────────────────────────────────

    async createOAuthAccount(data) {
      await prisma.oAuthAccount.create({ data })
    },

    async findOAuthAccount(providerId, providerUserId) {
      return (prisma.oAuthAccount.findUnique({
        where: { providerId_providerUserId: { providerId, providerUserId } },
      }) as Promise<OAuthAccount | null>)
    },

    // ── totp ────────────────────────────────────────────────

    async createTotpCredential(data) {
      return prisma.totpCredential.create({
        data: { ...data, createdAt: new Date() },
      }) as Promise<TotpCredential>
    },

    async findTotpCredential(userId) {
      return (prisma.totpCredential.findUnique({ where: { userId } }) as Promise<TotpCredential | null>)
    },

    async updateTotpLastUsedCounter(userId, counter) {
      const { count } = await prisma.totpCredential.updateMany({
        where: { userId, OR: [{ lastUsedCounter: null }, { lastUsedCounter: { lt: counter } }] },
        data: { lastUsedCounter: counter },
      })
      return count > 0
    },

    async deleteTotpCredential(userId) {
      await prisma.totpCredential.deleteMany({ where: { userId } })
    },

    // ── backup codes ────────────────────────────────────────

    async createBackupCodes(codes) {
      await prisma.backupCode.createMany({
        data: codes.map(c => ({ ...c, usedAt: null })),
      })
    },

    async findBackupCode(userId, codeHash) {
      return (prisma.backupCode.findFirst({
        where: { userId, codeHash },
      }) as Promise<BackupCode | null>)
    },

    async markBackupCodeUsed(id) {
      return (await prisma.backupCode.updateMany({ where: { id, usedAt: null }, data: { usedAt: new Date() } })).count > 0
    },

    async deleteAllBackupCodes(userId, exceptIds = []) {
      await prisma.backupCode.deleteMany({ where: { userId, id: { notIn: exceptIds } } })
    },

    // ── refresh tokens ───────────────────────────────────────

    // #if teams

    // ── teams ───────────────────────────────────────────────

    async createTeam(team, member) {
      await prisma.team.create({ data: team })
      await prisma.teamMember.create({ data: member })
    },
    async findTeams(by) {
      return (await prisma.team.findMany({ where: Array.isArray(by) ? { id: { in: by } } : by })) as Team[]
    },
    async setTeamOwner(id, from, to) {
      return (await prisma.team.updateMany({ where: { id, ownerId: from }, data: { ownerId: to } })).count > 0
    },
    async renameTeam(id, name) {
      await prisma.team.updateMany({ where: { id }, data: { name } })
    },
    // members and invitations follow through onDelete: Cascade
    async deleteTeam(id) {
      await prisma.team.deleteMany({ where: { id } })
    },
    async findTeamMember(teamId, userId) {
      return (await prisma.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } })) as TeamMember | null
    },
    async listTeamMembers(by) {
      return (await prisma.teamMember.findMany({ where: by })) as TeamMember[]
    },
    async addTeamMember(member, inviteId) {
      const { teamId, userId } = member
      const where = { teamId_userId: { teamId, userId } }
      try {
        // the first one changes nothing. It fails if the invitation is gone, so a late copy cannot add someone who has left again
        await prisma.$transaction([
          prisma.teamInvite.update({ where: { id: inviteId }, data: { teamId } }),
          prisma.teamMember.upsert({ where, create: member, update: {} }),
        ])
        return true
      } catch (err) {
        if ((await prisma.teamMember.findUnique({ where })) !== null) return true
        if ((err as { code?: string }).code === 'P2025') return false
        throw err
      }
    },
    async setTeamRole(teamId, userId, role) {
      return (await prisma.teamMember.updateMany({ where: { teamId, userId }, data: { role } })).count > 0
    },
    async removeTeamMember(teamId, userId) {
      await prisma.teamMember.deleteMany({ where: { teamId, userId } })
    },
    async createTeamInvite(invite) {
      await prisma.teamInvite.create({ data: invite })
    },
    async findTeamInvite(by) {
      return (await prisma.teamInvite.findUnique({ where: by })) as TeamInvite | null
    },
    async listTeamInvites(teamId) {
      return (await prisma.teamInvite.findMany({ where: { teamId } })) as TeamInvite[]
    },
    async deleteTeamInvite(id) {
      return (await prisma.teamInvite.deleteMany({ where: { id } })).count > 0
    },
    // #endif
    // #if passkeys

    // ── passkeys ────────────────────────────────────────────

    async createPasskey(passkey) {
      await prisma.passkey.create({ data: passkey })
    },
    async findPasskey(id) {
      return (await prisma.passkey.findUnique({ where: { id } })) as Passkey | null
    },
    async listPasskeys(userId) {
      return (await prisma.passkey.findMany({ where: { userId } })) as Passkey[]
    },
    async setPasskeyCounter(id, counter) {
      await prisma.passkey.updateMany({ where: { id }, data: { counter } })
    },
    async deletePasskey(id) {
      await prisma.passkey.deleteMany({ where: { id } })
    },
    async deletePasskeysOf(userId) {
      await prisma.passkey.deleteMany({ where: { userId } })
    },
    // #endif
  }
}
