import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  acceptedTermsAt: timestamp('accepted_terms_at').notNull(),
  createdAt: timestamp('created_at').notNull(),
  /** Base32 secret, sealed with AES-256-GCM (see security.ts). */
  totpSecret: text('totp_secret'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  /** Last TOTP time step accepted, so a code cannot be replayed. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  /** JSON array of HMAC hashes of unused backup codes. */
  backupCodeHashes: text('backup_code_hashes'),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Random, unguessable id, stored in the `sid` cookie. */
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** false while waiting for the second factor. */
    verified: integer('verified', { mode: 'boolean' }).notNull(),
    createdAt: timestamp('created_at').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable('password_resets', {
  /** HMAC of the emailed token; the token itself is never stored. */
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
})

export const conversations = sqliteTable(
  'conversations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title'),
    isGroup: integer('is_group', { mode: 'boolean' }).notNull(),
    ownerId: integer('owner_id').references(() => users.id),
    /** Highest message seq used in this conversation. */
    lastSeq: integer('last_seq').notNull().default(0),
    createdAt: timestamp('created_at').notNull(),
    lastActivityAt: timestamp('last_activity_at').notNull(),
  },
  (t) => [index('conversations_activity_idx').on(t.lastActivityAt)],
)

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    /** Messages with seq <= joinSeq were sent before this member joined. */
    joinSeq: integer('join_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    joinedAt: timestamp('joined_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    index('members_user_idx').on(t.userId),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id),
    seq: integer('seq').notNull(),
    senderId: integer('sender_id')
      .notNull()
      .references(() => users.id),
    /** Empty string once deleted. */
    body: text('body').notNull(),
    /** Id of a message in the same conversation, validated on write. */
    replyToId: integer('reply_to_id'),
    /** Client-chosen idempotency key, unique per sender and conversation. */
    clientId: text('client_id').notNull(),
    createdAt: timestamp('created_at').notNull(),
    editedAt: timestamp('edited_at'),
    deletedAt: timestamp('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_seq_uq').on(t.conversationId, t.seq),
    uniqueIndex('messages_client_uq').on(t.conversationId, t.senderId, t.clientId),
  ],
)
