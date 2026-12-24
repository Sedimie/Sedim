import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** Bumped on password reset; sessions from an older version are dead. */
  passwordVersion: integer('password_version').notNull().default(0),
  /** The invite this account used. Unique, so an invite works for one account. */
  inviteHash: text('invite_hash').notNull().unique(),
  /** Encrypted; null while two-factor is off. */
  totpSecret: text('totp_secret'),
  /** Last accepted TOTP time step, so a code cannot be replayed. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public identifier, safe to list. */
    id: text('id').primaryKey(),
    /** Hash of the cookie value. */
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    passwordVersion: integer('password_version').notNull(),
    /** Password accepted, second factor still outstanding. */
    pending: integer('pending', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const invites = sqliteTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  createdBy: text('created_by').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: integer('created_at').notNull(),
})

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable(
  'password_resets',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('password_resets_user_idx').on(t.userId)],
)
