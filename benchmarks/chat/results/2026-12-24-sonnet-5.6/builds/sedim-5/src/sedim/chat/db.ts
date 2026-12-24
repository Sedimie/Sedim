// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, count, desc, eq, getTableColumns, gt, inArray, lt, ne, or, sql } from 'drizzle-orm'
import { chatBlocks, chatConversations, chatMembers, chatMessages, type Db } from './schema'
import type { ChatDb } from './types'

export function createChatDb(db: Db): ChatDb {
  const memberIs = (conversationId: string, userId: string) =>
    and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId))
  const own = (userId: string) =>
    db.select({ id: chatMembers.conversationId }).from(chatMembers).where(eq(chatMembers.userId, userId))

  return {
    async createConversation(conversation, members) {
      await db.batch([
        db.insert(chatConversations).values(conversation).onConflictDoNothing(),
        db.insert(chatMembers).values(members).onConflictDoNothing(),
      ])
    },
    async findConversation(id) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.id, id)))[0] ?? null
    },
    async findDirect(directKey) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.directKey, directKey)))[0] ?? null
    },
    async listConversations(userId) {
      return db
        .select()
        .from(chatConversations)
        .where(inArray(chatConversations.id, own(userId)))
        .orderBy(desc(chatConversations.updatedAt))
    },

    async addMembers(members) {
      await db.insert(chatMembers).values(members).onConflictDoNothing()
    },
    async removeMember(conversationId, userId) {
      await db.delete(chatMembers).where(memberIs(conversationId, userId))
    },
    async setOwner(conversationId, userId) {
      await db.update(chatMembers).set({ role: 'owner' }).where(memberIs(conversationId, userId))
    },
    async findMember(conversationId, userId) {
      return (await db.select().from(chatMembers).where(memberIs(conversationId, userId)))[0] ?? null
    },
    async listMembers(conversationId) {
      return db.select().from(chatMembers).where(eq(chatMembers.conversationId, conversationId)).orderBy(sql`rowid`)
    },
    async listPeers(userId) {
      return db.select().from(chatMembers).where(inArray(chatMembers.conversationId, own(userId))).orderBy(sql`rowid`)
    },
    async setRead(conversationId, userId, seq) {
      await db
        .update(chatMembers)
        .set({ lastReadSeq: seq })
        .where(and(memberIs(conversationId, userId), lt(chatMembers.lastReadSeq, seq)))
    },

    async insertMessage(message) {
      await db.batch([
        db.insert(chatMessages).values(message),
        db
          .update(chatConversations)
          .set({ lastSeq: message.seq, updatedAt: message.createdAt })
          .where(eq(chatConversations.id, message.conversationId)),
      ])
    },
    async findMessage(id) {
      return (await db.select().from(chatMessages).where(eq(chatMessages.id, id)))[0] ?? null
    },
    async findMessages(ids) {
      return ids.length === 0 ? [] : db.select().from(chatMessages).where(inArray(chatMessages.id, ids))
    },
    async findSent(conversationId, senderId, clientId) {
      const rows = await db
        .select()
        .from(chatMessages)
        .where(
          and(eq(chatMessages.conversationId, conversationId), eq(chatMessages.senderId, senderId), eq(chatMessages.clientId, clientId)),
        )
      return rows[0] ?? null
    },
    async listMessages(conversationId, { after, before, limit }) {
      const rows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.conversationId, conversationId),
            after === undefined ? undefined : gt(chatMessages.seq, after),
            before === undefined ? undefined : lt(chatMessages.seq, before),
          ),
        )
        .orderBy(after === undefined ? desc(chatMessages.seq) : asc(chatMessages.seq))
        .limit(limit)
      return after === undefined ? rows.reverse() : rows
    },
    async listLastMessages(userId) {
      // joined, not a long list of conditions: SQLite limits how deep those can be
      return db
        .select(getTableColumns(chatMessages))
        .from(chatMessages)
        .innerJoin(
          chatConversations,
          and(eq(chatMessages.conversationId, chatConversations.id), eq(chatMessages.seq, chatConversations.lastSeq)),
        )
        .where(inArray(chatConversations.id, own(userId)))
    },
    async countUnread(userId) {
      return db
        .select({ conversationId: chatMessages.conversationId, unread: count() })
        .from(chatMembers)
        .innerJoin(
          chatMessages,
          and(
            eq(chatMessages.conversationId, chatMembers.conversationId),
            gt(chatMessages.seq, chatMembers.lastReadSeq),
            gt(chatMessages.seq, chatMembers.joinedSeq),
            ne(chatMessages.senderId, chatMembers.userId),
          ),
        )
        .where(eq(chatMembers.userId, userId))
        .groupBy(chatMessages.conversationId)
    },
    async updateMessage(id, { body, editedAt, deletedAt }) {
      await db.update(chatMessages).set({ body, editedAt, deletedAt }).where(eq(chatMessages.id, id))
    },

    async block(blockerId, blockedId) {
      await db.insert(chatBlocks).values({ blockerId, blockedId }).onConflictDoNothing()
    },
    async unblock(blockerId, blockedId) {
      await db.delete(chatBlocks).where(and(eq(chatBlocks.blockerId, blockerId), eq(chatBlocks.blockedId, blockedId)))
    },
    async listBlocked(blockerId) {
      return (await db.select().from(chatBlocks).where(eq(chatBlocks.blockerId, blockerId))).map(row => row.blockedId)
    },
    async isBlocked(a, b) {
      const rows = await db
        .select()
        .from(chatBlocks)
        .where(or(and(eq(chatBlocks.blockerId, a), eq(chatBlocks.blockedId, b)), and(eq(chatBlocks.blockerId, b), eq(chatBlocks.blockedId, a))))
        .limit(1)
      return rows.length > 0
    },
  }
}
