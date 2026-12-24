import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(), // always lower case
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'), // encrypted; non-null means two-factor is on
  totpLastStep: integer('totp_last_step'), // blocks reuse of a code
  createdAt: integer('created_at').notNull(),
})

export const invites = sqliteTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  bootstrap: integer('bootstrap', { mode: 'boolean' }).notNull().default(false),
  usedBy: text('used_by'),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(), // public handle, safe to show
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    pending: integer('pending', { mode: 'boolean' }).notNull(), // password ok, second factor not yet
    mfa: integer('mfa', { mode: 'boolean' }).notNull(), // this session proved the second factor
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const resetTokens = sqliteTable(
  'reset_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('reset_tokens_user_idx').on(t.userId)],
)
