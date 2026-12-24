import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const now = sql`(unixepoch() * 1000)`

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    name: text('name').notNull(),
    role: text('role', { enum: ['teacher', 'student'] }).notNull(),
    /** Set for students (their class). Not a foreign key: classes already reference users. */
    classId: integer('class_id'),
    totpSecret: text('totp_secret'),
    totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
    totpLastStep: integer('totp_last_step'),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('users_email_uq').on(t.email)],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull().default(now),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
)

/** Second login step waiting for a TOTP or backup code. */
export const pendingLogins = sqliteTable('pending_logins', {
  token: text('token').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: integer('expires_at').notNull(),
})

/** Secret chosen during TOTP setup, kept until it is enabled or expires. */
export const totpSetups = sqliteTable('totp_setups', {
  token: text('token').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: text('secret').notNull(),
  expiresAt: integer('expires_at').notNull(),
})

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

export const classes = sqliteTable('classes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  code: text('code').notNull(),
  teacherId: integer('teacher_id')
    .notNull()
    .references(() => users.id),
  createdAt: integer('created_at').notNull().default(now),
},
(t) => [uniqueIndex('classes_code_uq').on(t.code)])

export const homework = sqliteTable(
  'homework',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    classId: integer('class_id')
      .notNull()
      .references(() => classes.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    due: text('due').notNull(), // YYYY-MM-DD
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [index('homework_class_idx').on(t.classId, t.due)],
)

export const conversations = sqliteTable(
  'conversations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind', { enum: ['private', 'group'] }).notNull(),
    title: text('title'),
    ownerId: integer('owner_id').references(() => users.id),
    /** Sorted "lowId:highId" for private conversations, null for groups. One per pair. */
    pairKey: text('pair_key'),
    lastSeq: integer('last_seq').notNull().default(0),
    lastActivityAt: integer('last_activity_at').notNull().default(now),
    createdAt: integer('created_at').notNull().default(now),
  },
  (t) => [uniqueIndex('conversations_pair_uq').on(t.pairKey)],
)

export const conversationMembers = sqliteTable(
  'conversation_members',
  {
    conversationId: integer('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** First seq this member can see (5.4: added people see only messages from then on). */
    fromSeq: integer('from_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull().default(0),
    joinedAt: integer('joined_at').notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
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
    clientId: text('client_id').notNull(),
    body: text('body').notNull(),
    replyToId: integer('reply_to_id').references((): any => messages.id),
    createdAt: integer('created_at').notNull(),
    editedAt: integer('edited_at'),
    deletedAt: integer('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_seq_uq').on(t.conversationId, t.seq),
    uniqueIndex('messages_client_uq').on(t.conversationId, t.senderId, t.clientId),
  ],
)
