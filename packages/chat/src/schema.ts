// src/sedim/chat/schema.ts
// Chat tables for Drizzle on SQLite. Export them from your schema file, then run a migration.

import { index, integer, primaryKey, sqliteTable, text, uniqueIndex, type BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'

const time = (name: string) => integer(name, { mode: 'timestamp_ms' })
const conversationId = () =>
  text('conversation_id')
    .notNull()
    .references(() => chatConversations.id, { onDelete: 'cascade' })

export const chatConversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  directKey: text('direct_key').unique(),
  announcement: integer('announcement', { mode: 'boolean' }).notNull().default(false),
  lastSeq: integer('last_seq').notNull().default(0),
  createdAt: time('created_at').notNull(),
  updatedAt: time('updated_at').notNull(),
})

export const chatMembers = sqliteTable(
  'chat_members',
  {
    conversationId: conversationId(),
    userId: text('user_id').notNull(),
    name: text('name').notNull(),
    role: text('role', { enum: ['owner', 'member'] }).notNull(),
    joinedSeq: integer('joined_seq').notNull(),
    lastReadSeq: integer('last_read_seq').notNull(),
  },
  t => ({ pk: primaryKey({ columns: [t.conversationId, t.userId] }), byUser: index('chat_members_user').on(t.userId) }),
)

export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    conversationId: conversationId(),
    seq: integer('seq').notNull(),
    senderId: text('sender_id').notNull(),
    clientId: text('client_id').notNull(),
    body: text('body').notNull(),
    replyToId: text('reply_to_id'),
    createdAt: time('created_at').notNull(),
    editedAt: time('edited_at'),
    deletedAt: time('deleted_at'),
  },
  t => ({
    bySeq: uniqueIndex('chat_messages_seq').on(t.conversationId, t.seq),
    byClient: uniqueIndex('chat_messages_client').on(t.conversationId, t.senderId, t.clientId),
  }),
)

export const chatReactions = sqliteTable(
  'chat_reactions',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    emoji: text('emoji').notNull(),
  },
  t => ({ pk: primaryKey({ columns: [t.messageId, t.userId, t.emoji] }) }),
)

export const chatFiles = sqliteTable(
  'chat_files',
  {
    id: text('id').primaryKey(),
    conversationId: conversationId(),
    uploaderId: text('uploader_id').notNull(),
    messageId: text('message_id'),
    name: text('name').notNull(),
    type: text('type').notNull(),
    size: integer('size').notNull(),
    createdAt: time('created_at').notNull(),
  },
  t => ({ byMessage: index('chat_files_message').on(t.messageId), byUploader: index('chat_files_uploader').on(t.uploaderId) }),
)

export const chatBlocks = sqliteTable(
  'chat_blocks',
  { blockerId: text('blocker_id').notNull(), blockedId: text('blocked_id').notNull() },
  t => ({ pk: primaryKey({ columns: [t.blockerId, t.blockedId] }) }),
)

// #if push
export const chatPushDevices = sqliteTable(
  'chat_push_devices',
  {
    endpoint: text('endpoint').primaryKey(),
    userId: text('user_id').notNull(),
    sessionId: text('session_id').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
  },
  t => ({ byUser: index('chat_push_devices_user').on(t.userId) }),
)

// #endif
export type Db = Pick<
  BaseSQLiteDatabase<'sync' | 'async', unknown>,
  | 'select' | 'insert' | 'update' | 'delete'
  // #if mysql
  | 'transaction' // never stamped: the queries are type checked with this file, those for MySQL too
  // #endif
>
