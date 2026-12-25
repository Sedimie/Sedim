// src/sedim/chat/schema.ts
// Chat tables for Drizzle on Postgres. Export them from your schema file, then run a migration.

import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uniqueIndex, type PgDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core'

const time = (name: string) => timestamp(name, { withTimezone: true, precision: 3 })
const conversationId = () =>
  text('conversation_id')
    .notNull()
    .references(() => chatConversations.id, { onDelete: 'cascade' })

export const chatConversations = pgTable('chat_conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  directKey: text('direct_key').unique(),
  announcement: boolean('announcement').notNull().default(false),
  lastSeq: integer('last_seq').notNull().default(0),
  createdAt: time('created_at').notNull(),
  updatedAt: time('updated_at').notNull(),
})

export const chatMembers = pgTable(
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

export const chatMessages = pgTable(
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

export const chatReactions = pgTable(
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

export const chatFiles = pgTable(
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

export const chatBlocks = pgTable(
  'chat_blocks',
  { blockerId: text('blocker_id').notNull(), blockedId: text('blocked_id').notNull() },
  t => ({ pk: primaryKey({ columns: [t.blockerId, t.blockedId] }) }),
)

// #if push
export const chatPushDevices = pgTable(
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
export type Db = Pick<PgDatabase<PgQueryResultHKT>, 'select' | 'insert' | 'update' | 'delete' | 'with' | '$with'>
