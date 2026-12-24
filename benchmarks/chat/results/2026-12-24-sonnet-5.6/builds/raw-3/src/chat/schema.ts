import { sqliteTable, text, integer, index, uniqueIndex, primaryKey } from 'drizzle-orm/sqlite-core'

export const conversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  /** null for a one-to-one conversation */
  title: text('title'),
  /** null for a one-to-one conversation */
  ownerId: text('owner_id'),
  /** The two user ids of a one-to-one conversation, so that a pair has only one */
  directKey: text('direct_key').unique(),
  lastSeq: integer('last_seq').notNull().default(0),
  /** Grows with every new conversation or message. A counter, because timestamps can tie. */
  activity: integer('activity').notNull(),
}, t => [index('chat_conversations_activity').on(t.activity)])

export const members = sqliteTable('chat_members', {
  conversationId: text('conversation_id').notNull(),
  userId: text('user_id').notNull(),
  /** The member sees messages with a higher seq than this */
  joinedSeq: integer('joined_seq').notNull(),
  readSeq: integer('read_seq').notNull(),
}, t => [
  primaryKey({ columns: [t.conversationId, t.userId] }),
  index('chat_members_user').on(t.userId),
])

export const messages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull(),
  body: text('body').notNull(),
  clientId: text('client_id').notNull(),
  replyToId: text('reply_to_id'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  editedAt: integer('edited_at', { mode: 'timestamp_ms' }),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, t => [
  uniqueIndex('chat_messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('chat_messages_client_id').on(t.conversationId, t.senderId, t.clientId),
])
