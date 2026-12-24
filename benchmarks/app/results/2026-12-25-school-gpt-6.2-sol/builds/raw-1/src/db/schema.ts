import { integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const classes = sqliteTable('classes', {
  id: text().primaryKey(),
  name: text().notNull(),
  code: text().notNull().unique(),
  ownerId: text().notNull(),
})

export const users = sqliteTable('users', {
  id: text().primaryKey(),
  email: text().notNull().unique(),
  passwordHash: text().notNull(),
  name: text().notNull(),
  role: text({ enum: ['teacher', 'student'] }).notNull(),
  classId: text().references(() => classes.id),
  totpSecret: text(),
})

export const homework = sqliteTable('homework', {
  id: text().primaryKey(),
  classId: text().notNull().references(() => classes.id),
  text: text().notNull(),
  due: text().notNull(),
})

export const sessions = sqliteTable('sessions', {
  id: text().primaryKey(),
  userId: text().notNull().references(() => users.id),
  createdAt: text().notNull(),
})

export const tokens = sqliteTable('tokens', {
  id: text().primaryKey(),
  userId: text().notNull().references(() => users.id),
  purpose: text({ enum: ['login', 'setup', 'reset', 'backup'] }).notNull(),
  secret: text(),
  expiresAt: integer().notNull(),
})

export const conversations = sqliteTable('conversations', {
  id: text().primaryKey(),
  title: text(),
  ownerId: text().notNull().references(() => users.id),
  privateKey: text().unique(),
  seq: integer().notNull().default(0),
  activity: integer().notNull(),
})

export const members = sqliteTable('members', {
  conversationId: text().notNull().references(() => conversations.id),
  userId: text().notNull().references(() => users.id),
  joinedSeq: integer().notNull(),
  readSeq: integer().notNull(),
}, table => [primaryKey({ columns: [table.conversationId, table.userId] })])

export const messages = sqliteTable('messages', {
  id: text().primaryKey(),
  conversationId: text().notNull().references(() => conversations.id),
  senderId: text().notNull().references(() => users.id),
  seq: integer().notNull(),
  clientId: text().notNull(),
  body: text().notNull(),
  replyTo: text(),
  createdAt: text().notNull(),
  editedAt: text(),
  deletedAt: text(),
}, table => [
  uniqueIndex('message_seq').on(table.conversationId, table.seq),
  uniqueIndex('message_retry').on(table.conversationId, table.senderId, table.clientId),
])
