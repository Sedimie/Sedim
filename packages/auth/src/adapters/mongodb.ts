import { type Collection, type Db, ObjectId, type OptionalUnlessRequiredId } from 'mongodb'
import type { Session } from '../core/session.js'
import type { BackupCode, DatabaseAdapter, OAuthAccount, OtpToken, TotpCredential, User } from './types.js'
// #if teams
import type { Team, TeamInvite, TeamMember } from './types.js'
// #endif
// #if passkeys
import type { Passkey } from './types.js'
// #endif

// ── Auth queries for MongoDB ──────────────────────────────────
// People are in `users`, together with the fields your app keeps there. Everything else is in auth_* collections.

type UserDoc = Omit<User, 'id'> & { _id: ObjectId }
// #if teams
/** In one document, so that joining and using up an invitation cannot get in each other's way. */
type TeamDoc = Team & { members: TeamMember[]; invites: TeamInvite[] }
// #endif

const plain = { projection: { _id: 0 } } as const
// an id that is no ObjectId belongs to nobody
const byId = (id: string) => ({ _id: new ObjectId(/^[0-9a-f]{24}$/.test(id) ? id : '0'.repeat(24)) })

function toUser(doc: UserDoc | null): User | null {
  if (!doc) return null
  const { _id, ...fields } = doc
  // people from before auth was added lack its fields
  const missing = { emailVerified: false, passwordHash: null, failedLoginAttempts: 0, lockedAt: null, createdAt: _id.getTimestamp() }
  return { ...missing, ...fields, id: _id.toHexString() }
}

export function createMongoAdapter(db: Db): DatabaseAdapter {
  const users = db.collection<UserDoc>('users')
  const sessions = db.collection<Session>('auth_sessions')
  const otpTokens = db.collection<OtpToken>('auth_otp_tokens')
  const oauthAccounts = db.collection<OAuthAccount>('auth_oauth_accounts')
  const totpCredentials = db.collection<TotpCredential>('auth_totp_credentials')
  const backupCodes = db.collection<BackupCode>('auth_backup_codes')
  // #if teams
  const teams = db.collection<TeamDoc>('auth_teams')
  // #endif
  // #if passkeys
  const passkeys = db.collection<Passkey>('auth_passkeys')
  // #endif

  async function createIndexes(): Promise<void> {
    const unique = { unique: true }
    await Promise.all([
      sessions.createIndex({ id: 1 }, unique),
      sessions.createIndex({ userId: 1 }),
      otpTokens.createIndex({ tokenHash: 1 }, unique),
      otpTokens.createIndex({ id: 1 }, unique),
      otpTokens.createIndex({ userId: 1 }),
      oauthAccounts.createIndex({ providerId: 1, providerUserId: 1 }, unique),
      oauthAccounts.createIndex({ userId: 1 }),
      totpCredentials.createIndex({ userId: 1 }, unique),
      backupCodes.createIndex({ id: 1 }, unique),
      backupCodes.createIndex({ userId: 1 }),
      // #if teams
      teams.createIndex({ id: 1 }, unique),
      teams.createIndex({ ownerId: 1 }),
      teams.createIndex({ 'members.userId': 1 }),
      teams.createIndex({ 'invites.id': 1 }),
      teams.createIndex({ 'invites.tokenHash': 1 }),
      // #endif
      // #if passkeys
      passkeys.createIndex({ id: 1 }, unique),
      passkeys.createIndex({ userId: 1 }),
      // #endif
    ])
  }

  // Its own name and filter, so that it fits next to an index on email you may have
  let emailIndex: Promise<unknown> | undefined
  const uniqueEmails = () =>
    (emailIndex ??= users
      .createIndex({ email: 1 }, { name: 'auth_email', unique: true, partialFilterExpression: { email: { $type: 'string' } } })
      .catch(err => {
        emailIndex = undefined
        throw new Error('Auth cannot keep emails unique in `users`. Are there two people with the same one?', { cause: err })
      }))

  // The indexes keep links and accounts unique, so nothing is added before they are there. If it fails, the next insert tries again
  let indexes: Promise<void> | undefined
  async function insert<T extends object>(collection: Collection<T>, rows: T[]): Promise<void> {
    indexes ??= createIndexes().catch(err => {
      indexes = undefined
      throw err
    })
    await indexes
    // copies, because the driver adds an _id to what it stores
    await collection.insertMany(rows.map(row => ({ ...row }) as unknown as OptionalUnlessRequiredId<T>))
  }

  return {
    // ── users ───────────────────────────────────────────────

    async createUser(data) {
      const doc: UserDoc = {
        _id: new ObjectId(),
        ...data,
        // #if rbac | abac
        role: 'user',
        // #endif
        emailVerified: false,
        failedLoginAttempts: 0,
        lockedAt: null,
        createdAt: new Date(),
      }
      await uniqueEmails()
      await insert(users, [doc])
      return toUser(doc)!
    },
    async findUserByEmail(email) {
      return toUser(await users.findOne({ email }))
    },
    async findUserById(id) {
      return toUser(await users.findOne(byId(id)))
    },
    async updateUser(id, data) {
      return toUser(await users.findOneAndUpdate(byId(id), { $set: data }, { returnDocument: 'after' }))!
    },
    async deleteUser(id) {
      // the account goes last, so a failure on the way can be tried again
      await sessions.deleteMany({ userId: id })
      await otpTokens.deleteMany({ userId: id })
      await oauthAccounts.deleteMany({ userId: id })
      await totpCredentials.deleteMany({ userId: id })
      await backupCodes.deleteMany({ userId: id })
      // #if teams
      await teams.updateMany({ 'members.userId': id }, { $pull: { members: { userId: id } } })
      // #endif
      // #if passkeys
      await passkeys.deleteMany({ userId: id })
      // #endif
      await users.deleteOne(byId(id))
    },

    // ── sessions ────────────────────────────────────────────

    createSession: session => insert(sessions, [session]),
    findSession: id => sessions.findOne({ id }, plain),
    findSessionById: id => sessions.findOne({ id }, plain),
    async updateSessionExpiry(id, expiresAt) {
      await sessions.updateOne({ id }, { $set: { expiresAt } })
    },
    async deleteSession(id) {
      await sessions.deleteOne({ id })
    },
    async deleteSessionById(id) {
      await sessions.deleteOne({ id })
    },
    async deleteAllUserSessions(userId) {
      await sessions.deleteMany({ userId })
    },
    findAllUserSessions: userId => sessions.find({ userId }, plain).toArray(),

    // ── otp tokens ──────────────────────────────────────────

    async createOtpToken(data) {
      const token: OtpToken = { id: crypto.randomUUID(), ...data }
      await insert(otpTokens, [token])
      return token
    },
    findOtpToken: (tokenHash, type) => otpTokens.findOne({ tokenHash, type }, plain),
    async deleteOtpToken(id) {
      return (await otpTokens.deleteOne({ id })).deletedCount > 0
    },
    async deleteOtpTokensOfType(userId, type) {
      await otpTokens.deleteMany({ userId, type })
    },
    async deleteExpiredOtpTokens(userId) {
      await otpTokens.deleteMany({ userId, expiresAt: { $lt: new Date() } })
    },

    // ── oauth accounts ──────────────────────────────────────

    createOAuthAccount: account => insert(oauthAccounts, [account]),
    findOAuthAccount: (providerId, providerUserId) => oauthAccounts.findOne({ providerId, providerUserId }, plain),

    // ── totp ────────────────────────────────────────────────

    async createTotpCredential(data) {
      const credential: TotpCredential = { ...data, createdAt: new Date() }
      await insert(totpCredentials, [credential])
      return credential
    },
    findTotpCredential: userId => totpCredentials.findOne({ userId }, plain),
    async updateTotpLastUsedCounter(userId, counter) {
      const isNewer = { $or: [{ lastUsedCounter: null }, { lastUsedCounter: { $lt: counter } }] }
      return (await totpCredentials.updateOne({ userId, ...isNewer }, { $set: { lastUsedCounter: counter } })).matchedCount > 0
    },
    async deleteTotpCredential(userId) {
      await totpCredentials.deleteOne({ userId })
    },

    // ── backup codes ────────────────────────────────────────

    createBackupCodes: codes => insert(backupCodes, codes.map(code => ({ ...code, usedAt: null }))),
    findBackupCode: (userId, codeHash) => backupCodes.findOne({ userId, codeHash }, plain),
    async markBackupCodeUsed(id) {
      return (await backupCodes.updateOne({ id, usedAt: null }, { $set: { usedAt: new Date() } })).matchedCount > 0
    },
    async deleteAllBackupCodes(userId, exceptIds = []) {
      await backupCodes.deleteMany({ userId, id: { $nin: exceptIds } })
    },
    // #if teams

    // ── teams ───────────────────────────────────────────────

    createTeam: (team, member) => insert(teams, [{ ...team, members: [member], invites: [] }]),
    findTeams: by =>
      teams
        .find<Team>(Array.isArray(by) ? { id: { $in: by } } : { ownerId: by.ownerId }, { projection: { _id: 0, members: 0, invites: 0 } })
        .toArray(),
    async setTeamOwner(id, from, to) {
      return (await teams.updateOne({ id, ownerId: from }, { $set: { ownerId: to } })).matchedCount > 0
    },
    async renameTeam(id, name) {
      await teams.updateOne({ id }, { $set: { name } })
    },
    async deleteTeam(id) {
      await teams.deleteOne({ id })
    },
    async findTeamMember(teamId, userId) {
      const team = await teams.findOne({ id: teamId, 'members.userId': userId })
      return team?.members.find(member => member.userId === userId) ?? null
    },
    async listTeamMembers(by) {
      if ('teamId' in by) return (await teams.findOne({ id: by.teamId }))?.members ?? []
      const found = await teams.find({ 'members.userId': by.userId }).toArray()
      return found.flatMap(team => team.members.filter(member => member.userId === by.userId))
    },
    async addTeamMember(member, inviteId) {
      const { teamId, userId } = member
      // needs the invitation, so a copy of the request that comes late cannot add someone who has left again
      await teams.updateOne({ id: teamId, 'invites.id': inviteId, 'members.userId': { $ne: userId } }, { $push: { members: member } })
      return (await teams.countDocuments({ id: teamId, 'members.userId': userId })) > 0
    },
    async setTeamRole(teamId, userId, role) {
      return (await teams.updateOne({ id: teamId, 'members.userId': userId }, { $set: { 'members.$.role': role } })).matchedCount > 0
    },
    async removeTeamMember(teamId, userId) {
      await teams.updateOne({ id: teamId }, { $pull: { members: { userId } } })
    },
    async createTeamInvite(invite) {
      await teams.updateOne({ id: invite.teamId }, { $push: { invites: invite } })
    },
    async findTeamInvite(by) {
      const team = await teams.findOne('id' in by ? { 'invites.id': by.id } : { 'invites.tokenHash': by.tokenHash })
      return team?.invites.find(invite => ('id' in by ? invite.id === by.id : invite.tokenHash === by.tokenHash)) ?? null
    },
    async listTeamInvites(teamId) {
      return (await teams.findOne({ id: teamId }))?.invites ?? []
    },
    async deleteTeamInvite(id) {
      return (await teams.updateOne({ 'invites.id': id }, { $pull: { invites: { id } } })).modifiedCount > 0
    },
    // #endif
    // #if passkeys

    // ── passkeys ────────────────────────────────────────────

    createPasskey: passkey => insert(passkeys, [passkey]),
    findPasskey: id => passkeys.findOne({ id }, plain),
    listPasskeys: userId => passkeys.find({ userId }, plain).toArray(),
    async setPasskeyCounter(id, counter) {
      await passkeys.updateOne({ id }, { $set: { counter } })
    },
    async deletePasskey(id) {
      await passkeys.deleteOne({ id })
    },
    async deletePasskeysOf(userId) {
      await passkeys.deleteMany({ userId })
    },
    // #endif
  }
}
