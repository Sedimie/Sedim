import { sqliteTable, text, integer, primaryKey, index, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  /** Null for a one-to-one conversation without a title; groups always have one. */
  title: text('title'),
  /** Null for one-to-one conversations. */
  ownerId: text('owner_id'),
  /** Both user ids of a one-to-one conversation, sorted. Null for groups. */
  directKey: text('direct_key'),
  /** seq of the newest message, 0 if there is none. */
  lastSeq: integer('last_seq').notNull().default(0),
  /** Time of the latest activity, unique per event so that ordering has no ties. */
  activity: integer('activity').notNull(),
}, t => [uniqueIndex('conversations_direct_key').on(t.directKey)])

export const members = sqliteTable('conversation_members', {
  conversationId: text('conversation_id').notNull(),
  userId: text('user_id').notNull(),
  /** The member sees only messages with a higher seq than this. */
  joinedSeq: integer('joined_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
  /** When the member joined, on the same clock as conversations.activity. */
  joinedActivity: integer('joined_activity').notNull(),
}, t => [
  primaryKey({ columns: [t.conversationId, t.userId] }),
  index('conversation_members_user').on(t.userId),
])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull(),
  clientId: text('client_id').notNull(),
  body: text('body').notNull(),
  replyTo: text('reply_to'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  editedAt: integer('edited_at', { mode: 'timestamp_ms' }),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, t => [
  uniqueIndex('messages_conversation_seq').on(t.conversationId, t.seq),
  uniqueIndex('messages_client_id').on(t.conversationId, t.senderId, t.clientId),
])
