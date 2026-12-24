import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// Times are milliseconds since the epoch.

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name').notNull(),
  country: text('country', { enum: ['DE', 'AT', 'CH'] }).notNull(),
  /** Encrypted; null while two-factor is off. */
  totpSecret: text('totp_secret'),
  /** Last time step used to sign in, so a code works only once. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

const userId = () =>
  text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' })

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: userId(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (t) => [index('sessions_user').on(t.userId)])

/** Password was right, second factor still missing. */
export const pendingLogins = sqliteTable('pending_logins', {
  tokenHash: text('token_hash').primaryKey(),
  userId: userId(),
  expiresAt: integer('expires_at').notNull(),
})

export const totpSetups = sqliteTable('totp_setups', {
  tokenHash: text('token_hash').primaryKey(),
  userId: userId(),
  secret: text('secret').notNull(),
  expiresAt: integer('expires_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: userId(),
})

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: userId(),
  expiresAt: integer('expires_at').notNull(),
})

export const listings = sqliteTable('listings', {
  id: text('id').primaryKey(),
  sellerId: text('seller_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  priceCents: integer('price_cents').notNull(),
  sold: integer('sold', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
}, (t) => [index('listings_seller').on(t.sellerId), index('listings_open').on(t.sold, t.createdAt)])

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  /** Null for chats between two people. */
  ownerId: text('owner_id'),
  /** The two user ids, for chats between two people only. */
  directKey: text('direct_key').unique(),
  lastSeq: integer('last_seq').notNull().default(0),
  createdAt: integer('created_at').notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text('conversation_id').notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  userId: userId(),
  /** The member sees messages with a seq above this. */
  joinSeq: integer('join_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
  joinedAt: integer('joined_at').notNull(),
}, (t) => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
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
