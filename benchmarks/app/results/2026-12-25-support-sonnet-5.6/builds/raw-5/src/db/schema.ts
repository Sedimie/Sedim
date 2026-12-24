import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  termsAcceptedAt: integer('terms_accepted_at').notNull(),
  /** Encrypted. Null while two-factor is off. */
  totpSecret: text('totp_secret'),
  /** Time step of the last code used to log in, so that a code works once. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public id, safe to list. The cookie holds a different, secret token. */
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id),
    /** True between the password and the two-factor code. */
    pending: integer('pending', { mode: 'boolean' }).notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user').on(t.userId)],
)

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    userId: text('user_id').notNull().references(() => users.id),
    codeHash: text('code_hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.codeHash] })],
)

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: integer('expires_at').notNull(),
})

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  isGroup: integer('is_group', { mode: 'boolean' }).notNull(),
  title: text('title'),
  ownerId: text('owner_id').notNull().references(() => users.id),
  /** The two user ids of a one-to-one conversation; null for groups. */
  directKey: text('direct_key').unique(),
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivity: integer('last_activity').notNull(),
})

export const members = sqliteTable(
  'members',
  {
    conversationId: text('conversation_id').notNull().references(() => conversations.id),
    userId: text('user_id').notNull().references(() => users.id),
    /** The member sees only messages with a higher seq than this. */
    fromSeq: integer('from_seq').notNull(),
    readSeq: integer('read_seq').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)],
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
    createdAt: integer('created_at').notNull(),
    editedAt: integer('edited_at'),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_seq').on(t.conversationId, t.seq),
    uniqueIndex('messages_client').on(t.conversationId, t.senderId, t.clientId),
  ],
)
