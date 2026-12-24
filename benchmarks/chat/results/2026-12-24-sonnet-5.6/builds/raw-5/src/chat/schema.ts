import { sqliteTable, text, integer, primaryKey, index, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const conversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  /** null for a one-to-one conversation, set for a group */
  title: text('title'),
  /** null for a one-to-one conversation */
  ownerId: text('owner_id'),
  /** the two user ids of a one-to-one conversation, so that there is only one per pair */
  dmKey: text('dm_key').unique(),
  /** seq of the newest message, 0 if there is none */
  lastSeq: integer('last_seq').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
})

export const members = sqliteTable('chat_members', {
  conversationId: text('conversation_id').notNull(),
  userId: text('user_id').notNull(),
  /** the member sees only messages with a higher seq */
  fromSeq: integer('from_seq').notNull(),
  lastReadSeq: integer('last_read_seq').notNull(),
  joinedAt: integer('joined_at', { mode: 'timestamp_ms' }).notNull(),
}, t => [
  primaryKey({ columns: [t.conversationId, t.userId] }),
  index('chat_members_user').on(t.userId),
])

export const messages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  seq: integer('seq').notNull(),
  senderId: text('sender_id').notNull(),
  clientId: text('client_id').notNull(),
  /** empty once deleted */
  body: text('body').notNull(),
  replyToId: text('reply_to_id'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  editedAt: integer('edited_at', { mode: 'timestamp_ms' }),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
}, t => [
  uniqueIndex('chat_messages_seq').on(t.conversationId, t.seq),
  uniqueIndex('chat_messages_client').on(t.conversationId, t.senderId, t.clientId),
])
