import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const id = () => integer('id').primaryKey({ autoIncrement: true })
const userRef = (name: string) => integer(name).notNull().references(() => users.id)

export const users = sqliteTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  role: text('role', { enum: ['teacher', 'student'] }).notNull(),
  classId: integer('class_id'),
  /** Encrypted. Non-null means two-factor is on. */
  totpSecret: text('totp_secret'),
  /** Last accepted TOTP time step, so that a code works only once. */
  totpLastStep: integer('totp_last_step').notNull().default(0),
  totpSetupHash: text('totp_setup_hash'),
  totpSetupSecret: text('totp_setup_secret'),
  totpSetupExpires: integer('totp_setup_expires'),
})

export const classes = sqliteTable('classes', {
  id: id(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  teacherId: userRef('teacher_id'),
})

export const homework = sqliteTable('homework', {
  id: id(),
  classId: integer('class_id').notNull().references(() => classes.id),
  text: text('text').notNull(),
  due: text('due').notNull(),
}, t => [index('homework_class').on(t.classId, t.due)])

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  tokenHash: text('token_hash').notNull().unique(),
  userId: userRef('user_id'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, t => [index('sessions_user').on(t.userId)])

/** A login that passed the password and still needs the second factor. */
export const loginChallenges = sqliteTable('login_challenges', {
  tokenHash: text('token_hash').primaryKey(),
  userId: userRef('user_id'),
  expiresAt: integer('expires_at').notNull(),
})

export const backupCodes = sqliteTable('backup_codes', {
  userId: userRef('user_id'),
  codeHash: text('code_hash').notNull(),
}, t => [primaryKey({ columns: [t.userId, t.codeHash] })])

export const passwordResets = sqliteTable('password_resets', {
  tokenHash: text('token_hash').primaryKey(),
  userId: userRef('user_id'),
  expiresAt: integer('expires_at').notNull(),
})

export const conversations = sqliteTable('conversations', {
  id: id(),
  /** Null for private conversations. */
  title: text('title'),
  /** "lowId:highId" for private conversations, null for groups. */
  pairKey: text('pair_key').unique(),
  ownerId: integer('owner_id'),
  lastSeq: integer('last_seq').notNull().default(0),
  lastActivity: integer('last_activity').notNull(),
})

export const members = sqliteTable('members', {
  conversationId: integer('conversation_id').notNull().references(() => conversations.id),
  userId: userRef('user_id'),
  /** Only messages with a higher seq are visible to this member. */
  joinedSeq: integer('joined_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
}, t => [primaryKey({ columns: [t.conversationId, t.userId] }), index('members_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: id(),
  conversationId: integer('conversation_id').notNull().references(() => conversations.id),
  seq: integer('seq').notNull(),
  senderId: userRef('sender_id'),
  body: text('body').notNull(),
  clientId: text('client_id').notNull(),
  replyTo: integer('reply_to'),
  createdAt: integer('created_at').notNull(),
  editedAt: integer('edited_at'),
  deletedAt: integer('deleted_at'),
}, t => [
  uniqueIndex('messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('messages_client').on(t.conversationId, t.senderId, t.clientId),
])
