// src/sedim/chat/schema.ts
// Chat tables for Drizzle on MySQL. Export them from your schema file, then run a migration.

import { boolean, datetime, index, int, mysqlTable, primaryKey, text, uniqueIndex, varbinary, varchar } from 'drizzle-orm/mysql-core'
import type { MySql2Database } from 'drizzle-orm/mysql2'

// The names of the primary keys are those drizzle-kit reads back. With others, every push would make the keys anew, and fail.
// Keys need a length on MySQL. Text there ignores case and takes some emoji for the same, so where that matters it is varbinary.
const key = (name: string) => varchar(name, { length: 255 })
// "Ann" and "ann" can be two people
const person = (name: string) => varbinary(name, { length: 255 })

const time = (name: string) => datetime(name, { fsp: 3 })
const conversationId = () =>
  key('conversation_id')
    .notNull()
    .references(() => chatConversations.id, { onDelete: 'cascade' })

export const chatConversations = mysqlTable('chat_conversations', {
  id: key('id').primaryKey(),
  title: text('title'),
  directKey: varbinary('direct_key', { length: 511 }).unique(),
  announcement: boolean('announcement').notNull().default(false),
  lastSeq: int('last_seq').notNull().default(0),
  createdAt: time('created_at').notNull(),
  updatedAt: time('updated_at').notNull(),
})

export const chatMembers = mysqlTable(
  'chat_members',
  {
    conversationId: conversationId(),
    userId: person('user_id').notNull(),
    name: text('name').notNull(),
    role: varchar('role', { length: 255, enum: ['owner', 'member'] }).notNull(),
    joinedSeq: int('joined_seq').notNull(),
    lastReadSeq: int('last_read_seq').notNull(),
  },
  t => ({ pk: primaryKey({ name: 'chat_members_conversation_id_user_id', columns: [t.conversationId, t.userId] }), byUser: index('chat_members_user').on(t.userId) }),
)

export const chatMessages = mysqlTable(
  'chat_messages',
  {
    id: key('id').primaryKey(),
    conversationId: conversationId(),
    seq: int('seq').notNull(),
    senderId: person('sender_id').notNull(),
    clientId: varbinary('client_id', { length: 64 }).notNull(),
    body: text('body').notNull(),
    replyToId: key('reply_to_id'),
    createdAt: time('created_at').notNull(),
    editedAt: time('edited_at'),
    deletedAt: time('deleted_at'),
  },
  t => ({
    bySeq: uniqueIndex('chat_messages_seq').on(t.conversationId, t.seq),
    byClient: uniqueIndex('chat_messages_client').on(t.conversationId, t.senderId, t.clientId),
  }),
)

export const chatReactions = mysqlTable(
  'chat_reactions',
  {
    messageId: key('message_id')
      .notNull()
      .references(() => chatMessages.id, { onDelete: 'cascade' }),
    userId: person('user_id').notNull(),
    emoji: varbinary('emoji', { length: 255 }).notNull(),
  },
  t => ({ pk: primaryKey({ name: 'chat_reactions_message_id_user_id_emoji', columns: [t.messageId, t.userId, t.emoji] }) }),
)

export const chatFiles = mysqlTable(
  'chat_files',
  {
    id: key('id').primaryKey(),
    conversationId: conversationId(),
    uploaderId: person('uploader_id').notNull(),
    messageId: key('message_id'),
    name: text('name').notNull(),
    type: text('type').notNull(),
    size: int('size').notNull(),
    createdAt: time('created_at').notNull(),
  },
  t => ({ byMessage: index('chat_files_message').on(t.messageId), byUploader: index('chat_files_uploader').on(t.uploaderId) }),
)

export const chatBlocks = mysqlTable(
  'chat_blocks',
  { blockerId: person('blocker_id').notNull(), blockedId: person('blocked_id').notNull() },
  t => ({ pk: primaryKey({ name: 'chat_blocks_blocker_id_blocked_id', columns: [t.blockerId, t.blockedId] }) }),
)

// #if push
export const chatPushDevices = mysqlTable(
  'chat_push_devices',
  {
    endpoint: varbinary('endpoint', { length: 2048 }).primaryKey(),
    userId: person('user_id').notNull(),
    sessionId: key('session_id').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
  },
  t => ({ byUser: index('chat_push_devices_user').on(t.userId) }),
)

// #endif
export type Db = Pick<MySql2Database, 'select' | 'insert' | 'update' | 'delete' | 'transaction'>
