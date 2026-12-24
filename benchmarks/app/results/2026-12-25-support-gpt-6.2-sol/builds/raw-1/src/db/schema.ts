import { index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'

export const users = sqliteTable('users', {
  id: text().primaryKey().notNull(),
  email: text().notNull().unique(),
  name: text().notNull(),
  password: text().notNull(),
  totpSecret: text(),
  totpStep: integer(),
})

export const sessions = sqliteTable('sessions', {
  id: text().primaryKey().notNull(),
  tokenHash: text().notNull().unique(),
  userId: text().notNull().references(() => users.id),
  createdAt: integer().notNull(),
  expiresAt: integer().notNull(),
}, t => [index('sessions_user').on(t.userId)])

export const authTokens = sqliteTable('auth_tokens', {
  hash: text().primaryKey().notNull(),
  userId: text().notNull().references(() => users.id),
  kind: text({ enum: ['reset', 'login', 'setup', 'backup'] }).notNull(),
  expiresAt: integer().notNull(),
  data: text(),
}, t => [index('tokens_user_kind').on(t.userId, t.kind)])

export const conversations = sqliteTable('conversations', {
  id: text().primaryKey().notNull(),
  title: text(),
  ownerId: text().references(() => users.id),
  directKey: text().unique(),
  activity: integer().notNull(),
  seq: integer().notNull().default(0),
})

export const members = sqliteTable('members', {
  conversationId: text().notNull().references(() => conversations.id),
  userId: text().notNull().references(() => users.id),
  joinedAfter: integer().notNull().default(0),
  readSeq: integer().notNull().default(0),
}, t => [
  primaryKey({ columns: [t.conversationId, t.userId] }),
  index('members_user').on(t.userId),
])

export const messages = sqliteTable('messages', {
  id: text().primaryKey().notNull(),
  conversationId: text().notNull().references(() => conversations.id),
  seq: integer().notNull(),
  senderId: text().notNull().references(() => users.id),
  clientId: text().notNull(),
  body: text().notNull(),
  replyId: text(),
  createdAt: text().notNull(),
  editedAt: text(),
  deletedAt: text(),
}, t => [
  unique().on(t.conversationId, t.seq),
  unique().on(t.conversationId, t.senderId, t.clientId),
])
