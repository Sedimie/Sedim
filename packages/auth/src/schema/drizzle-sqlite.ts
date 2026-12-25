import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'
// #if passkeys | teams
import { index } from 'drizzle-orm/sqlite-core'
// #endif
// #if teams
import { primaryKey } from 'drizzle-orm/sqlite-core'
// #endif

// ── Auth schema for Drizzle — SQLite dialect ──────────────────
// SQLite has no native boolean or timestamp — use integer (0/1) and
// integer (unix ms) respectively. Drizzle handles the JS mapping.

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
  passwordHash: text('password_hash'),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  lockedAt: integer('locked_at', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  fresh: integer('fresh', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const otpTokens = sqliteTable('otp_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  type: text('type').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
})

export const oauthAccounts = sqliteTable('oauth_accounts', {
  providerId: text('provider_id').notNull(),
  providerUserId: text('provider_user_id').notNull(),
  userId: text('user_id').notNull(),
})

export const totpCredentials = sqliteTable('totp_credentials', {
  userId: text('user_id').primaryKey(),
  secret: text('secret').notNull(),
  lastUsedCounter: integer('last_used_counter'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: integer('used_at', { mode: 'timestamp_ms' }),
})

export const refreshTokens = sqliteTable('refresh_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  sessionId: text('session_id').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

// #if teams
export const teams = sqliteTable('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const teamMembers = sqliteTable(
  'team_members',
  {
    teamId: text('team_id').notNull(),
    userId: text('user_id').notNull(),
    role: text('role').notNull(),
    joinedAt: integer('joined_at', { mode: 'timestamp_ms' }).notNull(),
  },
  t => ({ pk: primaryKey({ columns: [t.teamId, t.userId] }), byUser: index('team_members_user').on(t.userId) }),
)

export const teamInvites = sqliteTable(
  'team_invites',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    email: text('email').notNull(),
    role: text('role').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  },
  t => ({ byTeam: index('team_invites_team').on(t.teamId) }),
)

// #endif
// #if passkeys
export const passkeys = sqliteTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull(),
    name: text('name').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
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
  refreshTokens,
  // #if teams
  teams,
  teamMembers,
  teamInvites,
  // #endif
  // #if passkeys
  passkeys,
  // #endif
}
