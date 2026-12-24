// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or } from 'drizzle-orm'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import { chatBlocks, chatConversations, chatMembers, chatMessages } from './schema'
import type { ChatDb } from './types'

// libSQL, because its `batch` stores several things at once or nothing
export function createChatDb(db: LibSQLDatabase<Record<string, never>>): ChatDb {
  const memberIs = (conversationId: string, userId: string) =>
    and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId))

  /** Ids of the user's conversations, to use inside another query. */
  const idsOf = (userId: string, only?: string) =>
    db
      .select({ id: chatMembers.conversationId })
      .from(chatMembers)
      .where(only === undefined ? eq(chatMembers.userId, userId) : memberIs(only, userId))

  return {
    async createConversation(conversation, members) {
      await db.batch([db.insert(chatConversations).values(conversation), db.insert(chatMembers).values(members)])
    },
    async findConversation(id) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.id, id)))[0] ?? null
    },
    async findDirect(directKey) {
      return (await db.select().from(chatConversations).where(eq(chatConversations.directKey, directKey)))[0] ?? null
    },
    async listConversations(userId, only) {
      return db
        .select()
        .from(chatConversations)
        .where(inArray(chatConversations.id, idsOf(userId, only)))
        .orderBy(desc(chatConversations.updatedAt))
    },

    async addMember(member) {
      await db.insert(chatMembers).values(member).onConflictDoNothing()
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
      return db.select().from(chatMembers).where(eq(chatMembers.conversationId, conversationId))
    },
    async listMembersSharedWith(userId, only) {
      return db.select().from(chatMembers).where(inArray(chatMembers.conversationId, idsOf(userId, only)))
    },
    async setRead(conversationId, userId, seq) {
      await db
        .update(chatMembers)
        .set({ lastReadSeq: seq })
        .where(and(memberIs(conversationId, userId), lt(chatMembers.lastReadSeq, seq)))
    },
    async countUnread(userId, only) {
      const rows = await db
        .select({ conversationId: chatMessages.conversationId, unread: count() })
        .from(chatMembers)
        .innerJoin(
          chatMessages,
          and(
            eq(chatMessages.conversationId, chatMembers.conversationId),
            gt(chatMessages.seq, chatMembers.lastReadSeq),
            gt(chatMessages.seq, chatMembers.joinedSeq),
          ),
        )
        .where(
          and(
            eq(chatMembers.userId, userId),
            only === undefined ? undefined : eq(chatMembers.conversationId, only),
            ne(chatMessages.senderId, userId),
            isNull(chatMessages.deletedAt),
          ),
        )
        .groupBy(chatMessages.conversationId)
      return new Map(rows.map(row => [row.conversationId, row.unread]))
    },

    async addMessage(message) {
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
      return db.select().from(chatMessages).where(inArray(chatMessages.id, ids))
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
    async listLastMessages(userId, only) {
      const rows = await db
        .select({ message: chatMessages })
        .from(chatConversations)
        .innerJoin(
          chatMessages,
          and(eq(chatMessages.conversationId, chatConversations.id), eq(chatMessages.seq, chatConversations.lastSeq)),
        )
        .where(inArray(chatConversations.id, idsOf(userId, only)))
      return rows.map(row => row.message)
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
