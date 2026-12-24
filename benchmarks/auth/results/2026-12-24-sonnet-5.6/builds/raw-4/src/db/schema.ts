import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** AES-GCM encrypted. Two-factor is on when this is set. */
  totpSecret: text('totp_secret'),
  /** Last accepted time step, so that a code cannot be replayed. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const invites = sqliteTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  /** Set once, when the invite is consumed. */
  usedBy: text('used_by'),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public identifier, safe to show to the user. */
    id: text('id').primaryKey(),
    /** Hash of the secret held in the cookie. */
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id),
    /** True between the password step and the two-factor step. */
    pending: integer('pending', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const resetTokens = sqliteTable(
  'reset_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('reset_tokens_user_idx').on(t.userId)],
)
