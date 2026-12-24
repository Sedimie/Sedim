import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(), // always lower case
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  termsAcceptedAt: integer('terms_accepted_at').notNull(),
  totpSecret: text('totp_secret'), // encrypted; two-factor is on when set
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(), // public identifier, safe to list
  tokenHash: text('token_hash').notNull().unique(),
  userId: text('user_id').notNull().references(() => users.id),
  pendingTotp: integer('pending_totp', { mode: 'boolean' }).notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId)])

export const backupCodes = sqliteTable('backup_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
}, (t) => [index('backup_codes_user').on(t.userId)])

export const resetTokens = sqliteTable('reset_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
})

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  ownerId: text('owner_id').references(() => users.id), // null for one-to-one
  directKey: text('direct_key').unique(), // the two user ids of a one-to-one chat
  lastSeq: integer('last_seq').notNull().default(0),
  activityAt: integer('activity_at').notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  userId: text('user_id').notNull().references(() => users.id),
  joinedSeq: integer('joined_seq').notNull(), // sees messages with a larger seq only
  readSeq: integer('read_seq').notNull(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull().references(() => users.id),
  clientId: text('client_id').notNull(),
  body: text('body').notNull(),
  replyToId: text('reply_to_id'),
  createdAt: integer('created_at').notNull(),
  editedAt: integer('edited_at'),
  deletedAt: integer('deleted_at'),
}, (t) => [
  uniqueIndex('messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('messages_client').on(t.conversationId, t.senderId, t.clientId),
])
