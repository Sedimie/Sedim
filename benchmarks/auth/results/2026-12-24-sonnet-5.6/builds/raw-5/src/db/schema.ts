import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** Encrypted TOTP secret; null while two-factor is off. */
  totpSecret: text('totp_secret'),
  /** Last accepted TOTP time step, so a code cannot be replayed. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public identifier, safe to show to the user. Not a credential. */
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** True after the password step when the second factor is still owed. */
    pendingTotp: integer('pending_totp', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const invites = sqliteTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  bootstrap: integer('bootstrap', { mode: 'boolean' }).notNull().default(false),
  usedBy: text('used_by'),
  createdAt: integer('created_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
})

export const resetTokens = sqliteTable('reset_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull(),
})
