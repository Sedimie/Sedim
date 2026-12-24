import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'), // encrypted; set means two-factor is on
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, (t) => [uniqueIndex('users_email').on(t.email)])

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  userId: text('user_id').notNull().references(() => users.id),
  pending: integer('pending', { mode: 'boolean' }).notNull(), // password ok, second factor missing
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [uniqueIndex('sessions_token').on(t.tokenHash), index('sessions_user').on(t.userId)])

export const backupCodes = sqliteTable('backup_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
}, (t) => [index('backup_codes_user').on(t.userId)])

export const resetTokens = sqliteTable('reset_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [index('reset_tokens_user').on(t.userId)])

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  isGroup: integer('is_group', { mode: 'boolean' }).notNull(),
  ownerId: text('owner_id').references(() => users.id),
  directKey: text('direct_key'), // the two user ids of a one-to-one chat
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivity: integer('last_activity').notNull(),
}, (t) => [uniqueIndex('conversations_direct').on(t.directKey)])

export const members = sqliteTable('members', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  userId: text('user_id').notNull().references(() => users.id),
  visibleAfter: integer('visible_after').notNull(), // sees messages with a higher seq only
  lastReadSeq: integer('last_read_seq').notNull(),
  joinedAt: integer('joined_at').notNull(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull().references(() => users.id),
  clientId: text('client_id').notNull(),
  body: text('body').notNull(),
  replyTo: text('reply_to'),
  createdAt: integer('created_at').notNull(),
  editedAt: integer('edited_at'),
  deletedAt: integer('deleted_at'),
}, (t) => [
  uniqueIndex('messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('messages_client').on(t.conversationId, t.senderId, t.clientId),
])
