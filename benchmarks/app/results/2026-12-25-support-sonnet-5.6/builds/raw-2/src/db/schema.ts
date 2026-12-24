import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// Times are milliseconds since the epoch.

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  acceptedTermsAt: integer('accepted_terms_at').notNull(),
  /** Encrypted base32 secret. Two-factor is on when this is set. */
  totpSecret: text('totp_secret'),
  /** Last time step used to log in, so a code works only once. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable('sessions', {
  /** Public id, shown in the session list. */
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: text('user_id').notNull().references(() => users.id),
  /** True between the password and the two-factor code. */
  pending: integer('pending', { mode: 'boolean' }).notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId)])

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
  /** The two user ids of a one-to-one conversation; null for a group. */
  directKey: text('direct_key').unique(),
  ownerId: text('owner_id').references(() => users.id),
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivity: integer('last_activity').notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  userId: text('user_id').notNull().references(() => users.id),
  /** The member sees only messages with a higher seq. */
  joinedSeq: integer('joined_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
  joinedAt: integer('joined_at').notNull(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull().references(() => conversations.id),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull().references(() => users.id),
  body: text('body').notNull(),
  replyToId: text('reply_to_id'),
  clientId: text('client_id').notNull(),
  createdAt: integer('created_at').notNull(),
  editedAt: integer('edited_at'),
  deletedAt: integer('deleted_at'),
}, (t) => [
  uniqueIndex('messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('messages_client').on(t.conversationId, t.senderId, t.clientId),
])
