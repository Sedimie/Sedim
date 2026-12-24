import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

// SQLite has no native timestamp type, so times are integers (unix ms) that Drizzle maps to Date.
const time = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  /** When the lock expires, if the account was locked. */
  lockedUntil: time('locked_until'),
  createdAt: time('created_at').notNull(),
})

export const invites = sqliteTable('invites', {
  /** SHA-256 of the code. */
  codeHash: text('code_hash').primaryKey(),
  /** Null for the BOOTSTRAP_INVITE. */
  createdBy: text('created_by'),
  /** The account that used the code. Null until then. */
  usedBy: text('used_by'),
  createdAt: time('created_at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  /** SHA-256 of the cookie value. */
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: time('expires_at').notNull(),
  fresh: integer('fresh', { mode: 'boolean' }).notNull().default(true),
  createdAt: time('created_at').notNull(),
}, t => [index('sessions_user_id').on(t.userId)])

/** Short-lived single-use tokens: password reset links, and logins waiting for a second factor. */
export const otpTokens = sqliteTable('otp_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull(),
  type: text('type', { enum: ['password-reset', 'mfa-pending'] }).notNull(),
  expiresAt: time('expires_at').notNull(),
}, t => [index('otp_tokens_user_id').on(t.userId)])

export const totpCredentials = sqliteTable('totp_credentials', {
  userId: text('user_id').primaryKey(),
  /** Encrypted with a key derived from AUTH_SECRET. */
  secret: text('secret').notNull(),
  lastUsedCounter: integer('last_used_counter'),
  createdAt: time('created_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: time('used_at'),
}, t => [index('backup_codes_user_id').on(t.userId)])
