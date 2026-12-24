import { sqliteTable, integer, text, uniqueIndex, index } from 'drizzle-orm/sqlite-core'

// Timestamps are stored as epoch milliseconds.

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  /** Last TOTP time step accepted, to stop a code being used twice. */
  totpLastStep: integer('totp_last_step'),
  createdAt: integer('created_at').notNull(),
})

/** A session id is the SHA-256 of the cookie token, so the token itself is never stored. */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    /** True between password check and the second factor. Pending sessions are not logged in. */
    pending: integer('pending', { mode: 'boolean' }).notNull().default(false),
    failedTotp: integer('failed_totp').notNull().default(0),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const totpSetups = sqliteTable('totp_setups', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  secret: text('secret').notNull(),
  expiresAt: integer('expires_at').notNull(),
})

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id').notNull(),
    codeHash: text('code_hash').notNull(),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id').notNull(),
  expiresAt: integer('expires_at').notNull(),
  usedAt: integer('used_at'),
})

export const conversations = sqliteTable('conversations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /** 'direct' for one-to-one, 'group' for groups. */
  kind: text('kind', { enum: ['direct', 'group'] }).notNull(),
  title: text('title'),
  /** Owner of a group. Null for direct chats. */
  ownerId: integer('owner_id'),
  /** Highest message seq used so far in this conversation. */
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivityAt: integer('last_activity_at').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: integer('conversation_id').notNull(),
    userId: integer('user_id').notNull(),
    /** Messages with seq <= joinSeq were sent before this person joined and are not shown. */
    joinSeq: integer('join_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull(),
    joinedAt: integer('joined_at').notNull(),
  },
  (t) => [
    uniqueIndex('members_pk').on(t.conversationId, t.userId),
    index('members_user_idx').on(t.userId),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id').notNull(),
    seq: integer('seq').notNull(),
    senderId: integer('sender_id').notNull(),
    body: text('body').notNull(),
    replyToId: integer('reply_to_id'),
    clientId: text('client_id').notNull(),
    createdAt: integer('created_at').notNull(),
    editedAt: integer('edited_at'),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_seq_idx').on(t.conversationId, t.seq),
    uniqueIndex('messages_client_idx').on(t.conversationId, t.senderId, t.clientId),
  ],
)
