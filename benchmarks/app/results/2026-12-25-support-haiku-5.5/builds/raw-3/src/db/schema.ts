import { sqliteTable, text, integer, uniqueIndex, primaryKey } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'), // encrypted at rest (see crypto.ts)
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  totpSetupToken: text('totp_setup_token'),
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: text('created_at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  pending: integer('pending', { mode: 'boolean' }).notNull().default(false), // password ok, TOTP still due
  createdAt: text('created_at').notNull(),
  expiresAt: text('expires_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  codeHash: text('code_hash').notNull(),
  usedAt: text('used_at'),
})

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: text('expires_at').notNull(),
  usedAt: text('used_at'),
})

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  isGroup: integer('is_group', { mode: 'boolean' }).notNull(),
  ownerId: text('owner_id'),
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivityAt: text('last_activity_at').notNull(),
  createdAt: text('created_at').notNull(),
})

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    userId: text('user_id').notNull().references(() => users.id),
    // Messages with seq > joinedAfterSeq are visible to this member.
    joinedAfterSeq: integer('joined_after_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull(),
    joinedAt: text('joined_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    seq: integer('seq').notNull(),
    senderId: text('sender_id').notNull().references(() => users.id),
    clientId: text('client_id').notNull(),
    body: text('body').notNull(),
    replyToId: text('reply_to_id'),
    createdAt: text('created_at').notNull(),
    editedAt: text('edited_at'),
    deletedAt: text('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_conv_seq').on(t.conversationId, t.seq),
    uniqueIndex('messages_idempotency').on(t.conversationId, t.senderId, t.clientId),
  ],
)
