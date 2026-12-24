import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// Timestamps are ISO-8601 text. Session/reset expiries are epoch milliseconds.

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(), // stored lower-cased
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name').notNull(),
  country: text('country').notNull(), // DE | AT | CH
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  totpSecret: text('totp_secret'), // encrypted base32 secret, set when 2FA is enabled
  totpLastStep: integer('totp_last_step'), // last accepted TOTP time step (replay protection)
  backupCodeHashes: text('backup_code_hashes'), // JSON array of sha256 hex, one per unused code
  createdAt: text('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(), // sha256 of the cookie value
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    pending: integer('pending', { mode: 'boolean' }).notNull().default(false), // true until 2FA passes
    attempts: integer('attempts').notNull().default(0), // failed 2FA attempts while pending
    createdAt: text('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable(
  'password_resets',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
    usedAt: text('used_at'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('password_resets_user_idx').on(t.userId)],
)

export const listings = sqliteTable(
  'listings',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title').notNull(),
    priceCents: integer('price_cents').notNull(),
    sellerId: integer('seller_id').notNull().references(() => users.id),
    sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('listings_seller_idx').on(t.sellerId), index('listings_feed_idx').on(t.sold, t.createdAt)],
)

export const conversations = sqliteTable('conversations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title'), // null for direct chats
  directKey: text('direct_key').unique(), // "lowUserId:highUserId" for direct chats, null for groups
  ownerId: integer('owner_id').notNull().references(() => users.id),
  seqCounter: integer('seq_counter').notNull().default(0), // last seq handed out in this chat
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(), // bumped on every new message, drives list order
})

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: integer('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    joinSeq: integer('join_seq').notNull(), // member only sees messages with seq > joinSeq
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    joinedAt: text('joined_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user_idx').on(t.userId)],
)

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    senderId: integer('sender_id').notNull().references(() => users.id),
    body: text('body').notNull(),
    replyToId: integer('reply_to_id'),
    clientId: text('client_id').notNull(), // app-generated, makes retries idempotent
    createdAt: text('created_at').notNull(),
    editedAt: text('edited_at'),
    deletedAt: text('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_conv_seq_uq').on(t.conversationId, t.seq),
    uniqueIndex('messages_client_uq').on(t.conversationId, t.senderId, t.clientId),
  ],
)
