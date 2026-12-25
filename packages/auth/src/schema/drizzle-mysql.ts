import { boolean, datetime, index, int, mysqlTable, primaryKey, text, varbinary, varchar } from 'drizzle-orm/mysql-core'

// ── Auth schema for Drizzle — MySQL dialect ───────────────────
// The names of the primary keys are those drizzle-kit reads back. With others, every push would make the keys anew, and fail.
// Keys need a length on MySQL. Text there ignores case and accents, so ids that differ only by case are varbinary.

const key = (name: string) => varchar(name, { length: 255 })
// without fsp, MySQL rounds to whole seconds
const time = (name: string) => datetime(name, { fsp: 3 })

export const users = mysqlTable('users', {
  id: varchar('id', { length: 255 }).primaryKey(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  // #if rbac | abac
  role: varchar('role', { length: 255 }).notNull().default('user'),
  // #endif
  emailVerified: boolean('email_verified').notNull().default(false),
  passwordHash: text('password_hash'),
  /** Consecutive failed login attempts. Reset to 0 on success. */
  failedLoginAttempts: int('failed_login_attempts').notNull().default(0),
  /** If locked, the timestamp when the lock expires. Null = not locked. */
  lockedAt: datetime('locked_at', { fsp: 3 }),
  createdAt: datetime('created_at', { fsp: 3 }).notNull(),
})

export const sessions = mysqlTable(
  'sessions',
  {
    id: key('id').primaryKey(),
    userId: key('user_id').notNull(),
    expiresAt: time('expires_at').notNull(),
    fresh: boolean('fresh').notNull().default(true),
    createdAt: time('created_at').notNull(),
  },
  t => ({ byUser: index('sessions_user').on(t.userId) }),
)

export const otpTokens = mysqlTable(
  'otp_tokens',
  {
    id: key('id').primaryKey(),
    userId: key('user_id').notNull(),
    tokenHash: key('token_hash').notNull().unique(),
    type: key('type').notNull(),
    expiresAt: time('expires_at').notNull(),
  },
  t => ({ byUser: index('otp_tokens_user').on(t.userId) }),
)

export const oauthAccounts = mysqlTable(
  'oauth_accounts',
  {
    providerId: key('provider_id').notNull(),
    providerUserId: varbinary('provider_user_id', { length: 255 }).notNull(),
    userId: key('user_id').notNull(),
  },
  t => ({ pk: primaryKey({ name: 'oauth_accounts_provider_id_provider_user_id', columns: [t.providerId, t.providerUserId] }), byUser: index('oauth_accounts_user').on(t.userId) }),
)

export const totpCredentials = mysqlTable('totp_credentials', {
  userId: key('user_id').primaryKey(),
  secret: text('secret').notNull(),
  lastUsedCounter: int('last_used_counter'),
  createdAt: time('created_at').notNull(),
})

export const backupCodes = mysqlTable(
  'backup_codes',
  {
    id: key('id').primaryKey(),
    userId: key('user_id').notNull(),
    codeHash: key('code_hash').notNull(),
    usedAt: time('used_at'),
  },
  t => ({ byUser: index('backup_codes_user').on(t.userId) }),
)

// #if teams
export const teams = mysqlTable(
  'teams',
  {
    id: key('id').primaryKey(),
    name: text('name').notNull(),
    ownerId: key('owner_id').notNull(),
    createdAt: time('created_at').notNull(),
  },
  t => ({ byOwner: index('teams_owner').on(t.ownerId) }),
)

export const teamMembers = mysqlTable(
  'team_members',
  {
    teamId: key('team_id').notNull(),
    userId: key('user_id').notNull(),
    role: key('role').notNull(),
    joinedAt: time('joined_at').notNull(),
  },
  t => ({ pk: primaryKey({ name: 'team_members_team_id_user_id', columns: [t.teamId, t.userId] }), byUser: index('team_members_user').on(t.userId) }),
)

export const teamInvites = mysqlTable(
  'team_invites',
  {
    id: key('id').primaryKey(),
    teamId: key('team_id').notNull(),
    email: key('email').notNull(),
    role: key('role').notNull(),
    tokenHash: key('token_hash').notNull().unique(),
    expiresAt: time('expires_at').notNull(),
  },
  t => ({ byTeam: index('team_invites_team').on(t.teamId) }),
)

// #endif
// #if passkeys
export const passkeys = mysqlTable(
  'passkeys',
  {
    // a passkey id has up to 1023 bytes, written as base64url
    id: varbinary('id', { length: 1400 }).primaryKey(),
    userId: key('user_id').notNull(),
    publicKey: text('public_key').notNull(),
    counter: int('counter', { unsigned: true }).notNull(),
    name: text('name').notNull(),
    createdAt: time('created_at').notNull(),
  },
  t => ({ byUser: index('passkeys_user').on(t.userId) }),
)

// #endif
export const authSchema = {
  users,
  sessions,
  otpTokens,
  oauthAccounts,
  totpCredentials,
  backupCodes,
  // #if teams
  teams,
  teamMembers,
  teamInvites,
  // #endif
  // #if passkeys
  passkeys,
  // #endif
}
