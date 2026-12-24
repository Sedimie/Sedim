import { integer, sqliteTable, text, uniqueIndex, index, primaryKey } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text().primaryKey(),
  email: text().notNull().unique(),
  password: text().notNull(),
  displayName: text().notNull(),
  country: text().notNull(),
  totp: text(),
})

export const sessions = sqliteTable('sessions', {
  id: text().primaryKey(),
  userId: text().notNull().references(() => users.id),
  createdAt: text().notNull(),
  expires: integer().notNull(),
  pending: integer({ mode: 'boolean' }).notNull(),
}, t => [index('session_user').on(t.userId)])

export const tokens = sqliteTable('tokens', {
  id: text().primaryKey(),
  userId: text().notNull().references(() => users.id),
  kind: text().notNull(),
  expires: integer().notNull(),
  value: text(),
}, t => [index('token_user_kind').on(t.userId, t.kind)])

export const listings = sqliteTable('listings', {
  order: integer().primaryKey({ autoIncrement: true }),
  id: text().notNull().unique(),
  title: text().notNull(),
  priceCents: integer().notNull(),
  sellerId: text().notNull().references(() => users.id),
  sold: integer({ mode: 'boolean' }).notNull().default(false),
}, t => [index('listing_seller').on(t.sellerId, t.sold)])

export const conversations = sqliteTable('conversations', {
  id: text().primaryKey(),
  title: text(),
  directKey: text().unique(),
  ownerId: text().references(() => users.id),
  seq: integer().notNull().default(0),
  activity: integer().notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text().notNull().references(() => conversations.id),
  userId: text().notNull().references(() => users.id),
  joinedAfter: integer().notNull(),
  readSeq: integer().notNull(),
}, t => [primaryKey({ columns: [t.conversationId, t.userId] }), index('member_user').on(t.userId)])

export const messages = sqliteTable('messages', {
  id: text().primaryKey(),
  conversationId: text().notNull().references(() => conversations.id),
  senderId: text().notNull().references(() => users.id),
  seq: integer().notNull(),
  body: text().notNull(),
  clientId: text().notNull(),
  replyId: text(),
  createdAt: text().notNull(),
  editedAt: text(),
  deletedAt: text(),
}, t => [
  uniqueIndex('message_seq').on(t.conversationId, t.seq),
  uniqueIndex('message_client').on(t.conversationId, t.senderId, t.clientId),
])
