// src/sedim/chat/db.ts
// The chat queries, written with Drizzle. Writes that belong together use a batch, which is
// atomic. Do not use db.transaction here: with a local libsql file, other requests fail while it is open.

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import { chatBlocks, chatConversations, chatMembers, chatMessages } from './schema'
import type { ChatDb } from './types'

export function createChatDb(db: LibSQLDatabase<Record<string, never>>): ChatDb {
  const memberIs = (conversationId: string, userId: string) =>
    and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId))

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
    async listConversations(userId) {
      const rows = await db
        .select({ conversation: chatConversations })
        .from(chatMembers)
        .innerJoin(chatConversations, eq(chatConversations.id, chatMembers.conversationId))
        .where(eq(chatMembers.userId, userId))
        .orderBy(desc(chatConversations.updatedAt))
      return rows.map(row => row.conversation)
    },

    async addMember(member) {
      await db.insert(chatMembers).values(member).onConflictDoNothing()
    },
    async removeMember(conversationId, userId, newOwnerId) {
      const remove = db.delete(chatMembers).where(memberIs(conversationId, userId))
      if (newOwnerId === undefined) await remove
      else await db.batch([remove, db.update(chatMembers).set({ role: 'owner' }).where(memberIs(conversationId, newOwnerId))])
    },
    async findMember(conversationId, userId) {
      return (await db.select().from(chatMembers).where(memberIs(conversationId, userId)))[0] ?? null
    },
    async listMembers(conversationIds) {
      return db.select().from(chatMembers).where(inArray(chatMembers.conversationId, conversationIds)).orderBy(sql`rowid`)
    },
    async setRead(conversationId, userId, seq) {
      await db
        .update(chatMembers)
        .set({ lastReadSeq: seq })
        .where(and(memberIs(conversationId, userId), lt(chatMembers.lastReadSeq, seq)))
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
    async listMessages(conversationId, joinedSeq, { after, before, limit }) {
      const rows = await db
        .select()
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.conversationId, conversationId),
            gt(chatMessages.seq, Math.max(joinedSeq, after ?? 0)),
            before === undefined ? undefined : lt(chatMessages.seq, before),
          ),
        )
        .orderBy(after === undefined ? desc(chatMessages.seq) : asc(chatMessages.seq))
        .limit(limit)
      return after === undefined ? rows.reverse() : rows
    },
    // joins rather than a list of ids, so it works however many conversations someone has
    async listLastMessages(userId) {
      const rows = await db
        .select({ message: chatMessages })
        .from(chatMembers)
        .innerJoin(chatConversations, eq(chatConversations.id, chatMembers.conversationId))
        .innerJoin(chatMessages, and(eq(chatMessages.conversationId, chatConversations.id), eq(chatMessages.seq, chatConversations.lastSeq)))
        .where(and(eq(chatMembers.userId, userId), gt(chatMessages.seq, chatMembers.joinedSeq)))
      return rows.map(row => row.message)
    },
    async countUnread(userId) {
      return db
        .select({ conversationId: chatMessages.conversationId, unread: sql<number>`count(*)` })
        .from(chatMembers)
        .innerJoin(chatMessages, eq(chatMessages.conversationId, chatMembers.conversationId))
        .where(
          and(
            eq(chatMembers.userId, userId),
            gt(chatMessages.seq, chatMembers.lastReadSeq),
            gt(chatMessages.seq, chatMembers.joinedSeq),
            ne(chatMessages.senderId, userId),
            isNull(chatMessages.deletedAt),
          ),
        )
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
