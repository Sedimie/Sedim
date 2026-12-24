// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { chatBlocks, chatConversations, chatMembers, chatMessages, type Db } from './schema.js'
import type { ChatDb } from './types.js'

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
    async listConversations(userId, before, limit) {
      const rows = await db
        .select({ conversation: chatConversations })
        .from(chatMembers)
        .innerJoin(chatConversations, eq(chatConversations.id, chatMembers.conversationId))
        .where(and(eq(chatMembers.userId, userId), before && lt(chatConversations.updatedAt, before)))
        .orderBy(desc(chatConversations.updatedAt))
        .limit(limit)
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
    async findMessages(ids) {
      return db.select().from(chatMessages).where(inArray(chatMessages.id, ids))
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
    async listLastMessages(conversations) {
      const newest = conversations.map(c => and(eq(chatMessages.conversationId, c.id), eq(chatMessages.seq, c.lastSeq)))
      return db.select().from(chatMessages).where(or(...newest))
    },
    async updateMessage(id, { body, editedAt, deletedAt }) {
      await db.update(chatMessages).set({ body, editedAt, deletedAt }).where(and(eq(chatMessages.id, id), isNull(chatMessages.deletedAt)))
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
