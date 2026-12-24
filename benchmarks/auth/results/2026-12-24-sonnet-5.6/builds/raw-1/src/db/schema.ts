import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** UNIQUE is what makes an invite single-use, even under concurrent signups. */
  inviteCode: text('invite_code').notNull().unique(),
  /** Bumped on password reset. Sessions with an older version are dead. */
  authVersion: integer('auth_version').notNull().default(0),
  /** AES-GCM encrypted. Null means two-factor is off. */
  totpSecret: text('totp_secret'),
  /** Last accepted TOTP time step, so a code cannot be replayed. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
})

export const invites = sqliteTable('invites', {
  code: text('code').primaryKey(),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public identifier, safe to list. The cookie secret is separate. */
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: integer('user_id').notNull().references(() => users.id),
    authVersion: integer('auth_version').notNull(),
    /** True between a correct password and the second factor. */
    pendingTotp: integer('pending_totp', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable(
  'password_resets',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: integer('user_id').notNull().references(() => users.id),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('password_resets_user_idx').on(t.userId)],
)
