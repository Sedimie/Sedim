import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(), // always lower case
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'), // encrypted; null while two-factor is off
  totpLastStep: integer('totp_last_step'), // a code works only once
  termsAcceptedAt: integer('terms_accepted_at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(), // public, shown in the session list
  tokenHash: text('token_hash').notNull().unique(),
  userId: text('user_id').notNull().references(() => users.id),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId)])

/** Password accepted, second factor still missing. */
export const pendingLogins = sqliteTable('pending_logins', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: integer('expires_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  userId: text('user_id').notNull().references(() => users.id),
  codeHash: text('code_hash').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.codeHash] })])

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
})

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  ownerId: text('owner_id').references(() => users.id), // groups only
  directKey: text('direct_key').unique(), // one-to-one only: the two user ids, sorted
  lastSeq: integer('last_seq').notNull().default(0),
  activityAt: integer('activity_at').notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  userId: text('user_id').notNull().references(() => users.id),
  joinSeq: integer('join_seq').notNull(), // sees only messages after this one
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
