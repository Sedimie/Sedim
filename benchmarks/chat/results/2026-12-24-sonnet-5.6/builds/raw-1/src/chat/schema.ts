import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const conversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  isGroup: integer('is_group', { mode: 'boolean' }).notNull(),
  title: text('title'),
  /** Groups only. */
  ownerId: text('owner_id'),
  /** One-to-one only: both user ids, so that a pair has one conversation. */
  directKey: text('direct_key'),
  /** Number of the newest message, 0 if there is none. */
  lastSeq: integer('last_seq').notNull().default(0),
  /** Unix ms, made strictly increasing so that the list has a stable order. */
  activity: integer('activity').notNull(),
}, t => [
  uniqueIndex('chat_conversations_direct_key').on(t.directKey),
  index('chat_conversations_activity').on(t.activity),
])

export const members = sqliteTable('chat_members', {
  conversationId: text('conversation_id').notNull(),
  userId: text('user_id').notNull(),
  /** The member sees messages with a higher number than this. */
  fromSeq: integer('from_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
}, t => [
  uniqueIndex('chat_members_conversation_user').on(t.conversationId, t.userId),
  index('chat_members_user').on(t.userId),
])

export const messages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull(),
  body: text('body').notNull(),
  replyToId: text('reply_to_id'),
  clientId: text('client_id').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  editedAt: integer('edited_at', { mode: 'timestamp_ms' }),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, t => [
  uniqueIndex('chat_messages_conversation_seq').on(t.conversationId, t.seq),
  uniqueIndex('chat_messages_client_id').on(t.conversationId, t.senderId, t.clientId),
])
