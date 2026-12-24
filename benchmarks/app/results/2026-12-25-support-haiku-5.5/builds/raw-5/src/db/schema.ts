import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// Timestamps are stored as epoch milliseconds.

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  /** Encrypted TOTP secret (AES-GCM, see auth/crypto.ts). */
  totpSecretEnc: text('totp_secret_enc'),
  /** Highest TOTP time step already accepted, to block code replay. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  totpSetupSecretEnc: text('totp_setup_secret_enc'),
  totpSetupTokenHash: text('totp_setup_token_hash'),
  totpSetupExpiresAt: integer('totp_setup_expires_at'),
  createdAt: integer('created_at').notNull(),
})

export const sessions = sqliteTable(
  'sessions',
  {
    /** Public session id, safe to list and revoke by. */
    id: text('id').primaryKey(),
    /** SHA-256 of the secret half of the session cookie. */
    tokenHash: text('token_hash').notNull(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** True after a password but before the second factor. Not a logged-in session. */
    pending: integer('pending', { mode: 'boolean' }).notNull().default(false),
    /** Failed second-factor attempts on a pending session. */
    attempts: integer('attempts').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

export const backupCodes = sqliteTable(
  'backup_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: integer('used_at'),
  },
  (t) => [index('backup_codes_user_idx').on(t.userId)],
)

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at').notNull(),
  usedAt: integer('used_at'),
})

export const conversations = sqliteTable('conversations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title'),
  isGroup: integer('is_group', { mode: 'boolean' }).notNull().default(false),
  /** Group owner. Null for one-to-one chats. */
  ownerId: integer('owner_id').references(() => users.id, { onDelete: 'set null' }),
  /** "<lowUserId>:<highUserId>" for a live one-to-one chat, so it can be found again. */
  directKey: text('direct_key').unique(),
  /** Last message seq handed out in this conversation. */
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivityAt: integer('last_activity_at').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const members = sqliteTable(
  'members',
  {
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The member sees only messages with seq greater than this. */
    fromSeq: integer('from_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    joinedAt: integer('joined_at').notNull(),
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
      .references(() => conversations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    senderId: integer('sender_id')
      .notNull()
      .references(() => users.id),
    /** Stored text, already card-number redacted. Empty after deletion. */
    body: text('body').notNull(),
    clientId: text('client_id').notNull(),
    replyToId: integer('reply_to_id'),
    createdAt: integer('created_at').notNull(),
    editedAt: integer('edited_at'),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_conv_seq_idx').on(t.conversationId, t.seq),
    // A retry with the same clientId returns the message already stored.
    uniqueIndex('messages_client_idx').on(t.conversationId, t.senderId, t.clientId),
  ],
)
