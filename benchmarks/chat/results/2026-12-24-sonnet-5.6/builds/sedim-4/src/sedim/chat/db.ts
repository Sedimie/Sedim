// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { chatBlocks, chatConversations, chatMembers, chatMessages, type Db } from './schema'
import type { ChatDb } from './types'

export function createChatDb(db: Db): ChatDb {
  const memberIs = (conversationId: string, userId: string) =>
    and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId))

  return {
    async createConversation(conversation) {
      await db.insert(chatConversations).values(conversation).onConflictDoNothing()
    },
    async findConversation(id) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.id, id)))[0] ?? null
    },
    async findDirect(directKey) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.directKey, directKey)))[0] ?? null
    },
    async listConversations(userId) {
      const rows = await db
        .select({ conversation: chatConversations })
        .from(chatMembers)
        .innerJoin(chatConversations, eq(chatConversations.id, chatMembers.conversationId))
        .where(eq(chatMembers.userId, userId))
        .orderBy(desc(chatConversations.updatedAt))
      return rows.map(row => row.conversation)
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
    async listMembers(conversationIds) {
      return db.select().from(chatMembers).where(inArray(chatMembers.conversationId, conversationIds))
    },
    async setRead(conversationId, userId, seq) {
      await db
        .update(chatMembers)
        .set({ lastReadSeq: seq })
        .where(and(memberIs(conversationId, userId), lt(chatMembers.lastReadSeq, seq)))
    },

    async nextSeq(conversationId) {
      const rows = await db
        .update(chatConversations)
        .set({ lastSeq: sql`${chatConversations.lastSeq} + 1`, updatedAt: new Date() })
        .where(eq(chatConversations.id, conversationId))
        .returning({ seq: chatConversations.lastSeq })
      if (!rows[0]) throw new Error('Conversation is gone')
      return rows[0].seq
    },
    async insertMessage(message) {
      return (await db.insert(chatMessages).values(message).onConflictDoNothing().returning({ id: chatMessages.id })).length > 0
    },
    async findMessage(id) {
      return (await db.select().from(chatMessages).where(eq(chatMessages.id, id)))[0] ?? null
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
    async listLastMessages(conversationIds) {
      // the newest stored one: a number stays unused if the process stopped between taking and storing it
      const newest = sql`(select max(m.seq) from chat_messages m where m.conversation_id = ${chatMessages.conversationId})`
      return db
        .select()
        .from(chatMessages)
        .where(and(inArray(chatMessages.conversationId, conversationIds), eq(chatMessages.seq, newest)))
    },
    async countUnread(userId) {
      return db
        .select({ conversationId: chatMessages.conversationId, unread: count() })
        .from(chatMembers)
        .innerJoin(
          chatMessages,
          and(eq(chatMessages.conversationId, chatMembers.conversationId), gt(chatMessages.seq, chatMembers.lastReadSeq)),
        )
        .where(and(eq(chatMembers.userId, userId), ne(chatMessages.senderId, userId), isNull(chatMessages.deletedAt)))
        .groupBy(chatMessages.conversationId)
    },
    async findMessages(ids) {
      return ids.length ? db.select().from(chatMessages).where(inArray(chatMessages.id, ids)) : []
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
