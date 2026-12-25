import { inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import type { Session } from '../core/session.js'
import type { DatabaseAdapter, User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './types.js'
// #if teams
import type { Team, TeamInvite, TeamMember } from './types.js'
// #endif
// #if passkeys
import type { Passkey } from './types.js'
// #endif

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
  // #if teams
  teams: DrizzleTable<Team>
  teamMembers: DrizzleTable<TeamMember>
  teamInvites: DrizzleTable<TeamInvite>
  // #endif
  // #if passkeys
  passkeys: DrizzleTable<Passkey>
  // #endif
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
  values(data: unknown): Promise<unknown>
}
/** MySQL has no `returning`. */
type DrizzleWrite = Promise<unknown> & { returning?(): Promise<unknown[]> }
interface DrizzleUpdateBuilder {
  // Promise<unknown> (not Promise<void>) so drivers whose terminal operations resolve to
  // a query-result object (e.g. Neon's NeonHttpQueryResult) stay assignable. The adapter
  // discards these results.
  set(data: unknown): { where(condition: unknown): DrizzleWrite }
}
interface DrizzleDeleteBuilder {
  where(condition: unknown): DrizzleWrite
}
interface DrizzleGtBuilder {
  where(condition: unknown): Promise<unknown>
}

/** How many rows a write changed. MySQL counts them, the others return them. */
async function changed(write: DrizzleWrite): Promise<number> {
  if (write.returning) return (await write.returning()).length
  const [result] = (await write) as [{ affectedRows: number }]
  return result.affectedRows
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
  // #if teams
  const { teams, teamMembers, teamInvites } = schema
  const memberIs = (teamId: string, userId: string) => and(eq(teamMembers['teamId'], teamId), eq(teamMembers['userId'], userId))

  // #endif
  return {
    // ── users ───────────────────────────────────────────────

    async createUser(data) {
      const id = crypto.randomUUID()
      await db
        .insert(schema.users)
        .values({ id, ...data, emailVerified: false, failedLoginAttempts: 0, lockedAt: null, createdAt: new Date() })
      // read again, for the defaults of the database
      return (await db.select().from(schema.users).where(eq(schema.users['id'], id)))[0] as User
    },

    async findUserByEmail(email) {
      const rows = await db.select().from(schema.users).where(eq(schema.users['email'], email))
      // MySQL also finds "jose@" for "josé@", which is someone else
      return (rows as User[]).find(user => user.email.toLowerCase() === email.toLowerCase()) ?? null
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

    async deleteUser(id) {
      const { users, sessions, otpTokens, oauthAccounts, totpCredentials, backupCodes } = schema
      // the account goes last, so a failure on the way can be tried again
      for (const table of [sessions, otpTokens, oauthAccounts, totpCredentials, backupCodes]) {
        await db.delete(table).where(eq(table['userId'], id))
      }
      // #if teams
      await db.delete(teamMembers).where(eq(teamMembers['userId'], id))
      // #endif
      // #if passkeys
      await db.delete(schema.passkeys).where(eq(schema.passkeys['userId'], id))
      // #endif
      await db.delete(users).where(eq(users['id'], id))
    },

    // ── sessions ────────────────────────────────────────────

    async createSession(session) {
      await db.insert(schema.sessions).values(session)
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
      const token: OtpToken = { id: crypto.randomUUID(), ...data }
      await db.insert(schema.otpTokens).values(token)
      return token
    },

    async findOtpToken(tokenHash, type) {
      const rows = await db
        .select()
        .from(schema.otpTokens)
        .where(and(eq(schema.otpTokens['tokenHash'], tokenHash), eq(schema.otpTokens['type'], type)))
      return (rows[0] as OtpToken) ?? null
    },

    async deleteOtpToken(id) {
      return (await changed(db.delete(schema.otpTokens).where(eq(schema.otpTokens['id'], id)))) > 0
    },

    async deleteOtpTokensOfType(userId, type) {
      await db.delete(schema.otpTokens).where(and(eq(schema.otpTokens['userId'], userId), eq(schema.otpTokens['type'], type)))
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
      await db.insert(schema.oauthAccounts).values(data)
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
      const credential: TotpCredential = { ...data, createdAt: new Date() }
      await db.insert(schema.totpCredentials).values(credential)
      return credential
    },

    async findTotpCredential(userId) {
      const rows = await db
        .select()
        .from(schema.totpCredentials)
        .where(eq(schema.totpCredentials['userId'], userId))
      return (rows[0] as TotpCredential) ?? null
    },

    async updateTotpLastUsedCounter(userId, counter) {
      const last = schema.totpCredentials['lastUsedCounter']
      const update = db
        .update(schema.totpCredentials)
        .set({ lastUsedCounter: counter })
        .where(and(eq(schema.totpCredentials['userId'], userId), or(isNull(last), lt(last, counter) as SQL)))
      return (await changed(update)) > 0
    },

    async deleteTotpCredential(userId) {
      await db.delete(schema.totpCredentials).where(eq(schema.totpCredentials['userId'], userId))
    },

    // ── backup codes ────────────────────────────────────────

    async createBackupCodes(codes) {
      await db.insert(schema.backupCodes).values(codes)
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
      const update = db
        .update(schema.backupCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(schema.backupCodes['id'], id), isNull(schema.backupCodes['usedAt'])))
      return (await changed(update)) > 0
    },

    async deleteAllBackupCodes(userId, exceptIds) {
      const others = exceptIds && notInArray(schema.backupCodes['id'], exceptIds)
      await db.delete(schema.backupCodes).where(and(eq(schema.backupCodes['userId'], userId), others))
    },

    // ── refresh tokens ───────────────────────────────────────

    // #if teams

    // ── teams ───────────────────────────────────────────────

    async createTeam(team, member) {
      await db.insert(teams).values(team)
      await db.insert(teamMembers).values(member)
    },
    async findTeams(by) {
      if (Array.isArray(by) && by.length === 0) return []
      const where = Array.isArray(by) ? inArray(teams['id'], by) : eq(teams['ownerId'], by.ownerId)
      return (await db.select().from(teams).where(where)) as Team[]
    },
    async setTeamOwner(id, from, to) {
      const where = and(eq(teams['id'], id), eq(teams['ownerId'], from))
      return (await changed(db.update(teams).set({ ownerId: to }).where(where))) > 0
    },
    async renameTeam(id, name) {
      await db.update(teams).set({ name }).where(eq(teams['id'], id))
    },
    async deleteTeam(id) {
      await db.delete(teamInvites).where(eq(teamInvites['teamId'], id))
      await db.delete(teamMembers).where(eq(teamMembers['teamId'], id))
      await db.delete(teams).where(eq(teams['id'], id))
    },
    async findTeamMember(teamId, userId) {
      return ((await db.select().from(teamMembers).where(memberIs(teamId, userId)))[0] as TeamMember) ?? null
    },
    async listTeamMembers(by) {
      const where = 'teamId' in by ? eq(teamMembers['teamId'], by.teamId) : eq(teamMembers['userId'], by.userId)
      return (await db.select().from(teamMembers).where(where)) as TeamMember[]
    },
    async addTeamMember(member, inviteId) {
      const isMember = async () => (await db.select().from(teamMembers).where(memberIs(member.teamId, member.userId))).length > 0
      if (await isMember()) return true
      // empty once the invitation is used, so a copy of the request that comes late cannot add someone who has left again
      const teamId = sql`(select ${teamInvites['teamId']} from ${teamInvites} where ${teamInvites['id']} = ${inviteId})`
      try {
        await db.insert(teamMembers).values({ ...member, teamId })
        return true
      } catch (err) {
        if (await isMember()) return true // another request was faster
        if ((await db.select().from(teamInvites).where(eq(teamInvites['id'], inviteId))).length === 0) return false
        throw err
      }
    },
    async setTeamRole(teamId, userId, role) {
      return (await changed(db.update(teamMembers).set({ role }).where(memberIs(teamId, userId)))) > 0
    },
    async removeTeamMember(teamId, userId) {
      await db.delete(teamMembers).where(memberIs(teamId, userId))
    },
    async createTeamInvite(invite) {
      await db.insert(teamInvites).values(invite)
    },
    async findTeamInvite(by) {
      const where = 'id' in by ? eq(teamInvites['id'], by.id) : eq(teamInvites['tokenHash'], by.tokenHash)
      return ((await db.select().from(teamInvites).where(where))[0] as TeamInvite) ?? null
    },
    async listTeamInvites(teamId) {
      return (await db.select().from(teamInvites).where(eq(teamInvites['teamId'], teamId))) as TeamInvite[]
    },
    async deleteTeamInvite(id) {
      return (await changed(db.delete(teamInvites).where(eq(teamInvites['id'], id)))) > 0
    },
    // #endif
    // #if passkeys

    // ── passkeys ────────────────────────────────────────────

    async createPasskey(passkey) {
      await db.insert(schema.passkeys).values(passkey)
    },
    async findPasskey(id) {
      return ((await db.select().from(schema.passkeys).where(eq(schema.passkeys['id'], id)))[0] as Passkey) ?? null
    },
    async listPasskeys(userId) {
      return (await db.select().from(schema.passkeys).where(eq(schema.passkeys['userId'], userId))) as Passkey[]
    },
    async setPasskeyCounter(id, counter) {
      await db.update(schema.passkeys).set({ counter }).where(eq(schema.passkeys['id'], id))
    },
    async deletePasskey(id) {
      await db.delete(schema.passkeys).where(eq(schema.passkeys['id'], id))
    },
    async deletePasskeysOf(userId) {
      await db.delete(schema.passkeys).where(eq(schema.passkeys['userId'], userId))
    },
    // #endif
  }
}
