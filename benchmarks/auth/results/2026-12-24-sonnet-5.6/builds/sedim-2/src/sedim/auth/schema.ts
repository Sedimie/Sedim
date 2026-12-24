import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

// SQLite has no native boolean or timestamp: integers, mapped by Drizzle.

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(), // always stored trimmed and lowercased
  passwordHash: text('password_hash').notNull(),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  lockedUntil: integer('locked_until', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(), // SHA-256 of the cookie token
  userId: text('user_id').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  fresh: integer('fresh', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
}, t => [index('sessions_user_id').on(t.userId)])

/** Short-lived single-use tokens: password reset links and logins waiting for a second factor. */
export const otpTokens = sqliteTable('otp_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull(),
  type: text('type', { enum: ['password-reset', 'pending-mfa'] }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
}, t => [index('otp_tokens_user_id').on(t.userId)])

export const totpCredentials = sqliteTable('totp_credentials', {
  userId: text('user_id').primaryKey(),
  secret: text('secret').notNull(), // AES-256-GCM encrypted
  lastUsedCounter: integer('last_used_counter'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  codeHash: text('code_hash').notNull(),
  usedAt: integer('used_at', { mode: 'timestamp_ms' }),
}, t => [index('backup_codes_user_id').on(t.userId)])

export const invites = sqliteTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  bootstrap: integer('bootstrap', { mode: 'boolean' }).notNull().default(false),
  usedBy: text('used_by'), // user id; null while the code is unused
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})
