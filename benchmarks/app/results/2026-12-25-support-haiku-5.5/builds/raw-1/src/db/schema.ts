import { integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })
const bool = (name: string) => integer(name, { mode: 'boolean' })

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  termsAcceptedAt: timestamp('terms_accepted_at').notNull(),
  createdAt: timestamp('created_at').notNull(),
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabled: bool('totp_enabled').notNull().default(false),
  totpLastStep: integer('totp_last_step').notNull().default(0),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  // A pending session exists between a correct password and a correct TOTP code.
  pending: bool('pending').notNull().default(false),
  createdAt: timestamp('created_at').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  codeHash: text('code_hash').notNull(),
  usedAt: timestamp('used_at'),
})

export const totpSetups = sqliteTable('totp_setups', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  secretEnc: text('secret_enc').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
})

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
})

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  isGroup: bool('is_group').notNull(),
  ownerId: text('owner_id').references(() => users.id, { onDelete: 'set null' }),
  // "min:max" of the two user ids for one-to-one chats, so one exists per pair.
  directKey: text('direct_key').unique(),
  lastSeq: integer('last_seq').notNull().default(0),
  createdAt: timestamp('created_at').notNull(),
  lastActivityAt: timestamp('last_activity_at').notNull(),
})

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // The member sees only messages with seq greater than this.
    joinedSeq: integer('joined_seq').notNull().default(0),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    joinedAt: timestamp('joined_at').notNull(),
    leftAt: timestamp('left_at'),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    senderId: text('sender_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    body: text('body').notNull(),
    replyToId: text('reply_to_id'),
    createdAt: timestamp('created_at').notNull(),
    editedAt: timestamp('edited_at'),
    deletedAt: timestamp('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_conversation_seq_idx').on(t.conversationId, t.seq),
    // Makes a retried send with the same clientId idempotent.
    uniqueIndex('messages_sender_client_idx').on(t.senderId, t.clientId),
  ],
)
