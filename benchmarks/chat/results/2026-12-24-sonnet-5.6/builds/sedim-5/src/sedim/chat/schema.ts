// src/sedim/chat/schema.ts
// Chat tables for Drizzle on SQLite. Export them from your schema file, then run a migration.

import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'

const time = (name: string) => integer(name, { mode: 'timestamp_ms' })
const conversationId = () =>
  text('conversation_id')
    .notNull()
    .references(() => chatConversations.id, { onDelete: 'cascade' })

export const chatConversations = sqliteTable('chat_conversations', {
  id: text('id').primaryKey(),
  title: text('title'),
  directKey: text('direct_key').unique(),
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
    /** Id of the message this one answers, in the same conversation. */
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

export const chatBlocks = sqliteTable(
  'chat_blocks',
  { blockerId: text('blocker_id').notNull(), blockedId: text('blocked_id').notNull() },
  t => ({ pk: primaryKey({ columns: [t.blockerId, t.blockedId] }) }),
)

/** `batch` stores several changes as one transaction. */
export type Db = Pick<LibSQLDatabase, 'select' | 'insert' | 'update' | 'delete' | 'batch'>
