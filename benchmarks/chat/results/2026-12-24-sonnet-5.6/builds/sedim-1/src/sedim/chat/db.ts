// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, desc, eq, getTableColumns, gt, inArray, lt, or, sql } from 'drizzle-orm'
import type { LibSQLDatabase } from 'drizzle-orm/libsql'
import { chatBlocks, chatConversations, chatMembers, chatMessages } from './schema'
import type { ChatDb } from './types'

// batch() is how libsql runs several statements as one transaction
type Db = Pick<LibSQLDatabase, 'select' | 'insert' | 'update' | 'delete' | 'batch'>

export function createChatDb(db: Db): ChatDb {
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
    async removeMember(conversationId, userId) {
      const here = sql`${chatMembers.conversationId} = ${conversationId}`
      await db.batch([
        db.delete(chatMembers).where(memberIs(conversationId, userId)),
        // a group without an owner could never change its members again
        db
          .update(chatMembers)
          .set({ role: 'owner' })
          .where(
            sql`rowid = (select min(rowid) from ${chatMembers} where ${here})
              and not exists (select 1 from ${chatMembers} where ${here} and ${chatMembers.role} = 'owner')`,
          ),
      ])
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

    async appendMessage(message) {
      const { conversationId, senderId, seq, createdAt } = message
      await db.batch([
        db.insert(chatMessages).values(message),
        db.update(chatConversations).set({ lastSeq: seq, updatedAt: createdAt }).where(eq(chatConversations.id, conversationId)),
        db.update(chatMembers).set({ lastReadSeq: seq }).where(memberIs(conversationId, senderId)),
      ])
    },
    async findMessage(id) {
      return (await db.select().from(chatMessages).where(eq(chatMessages.id, id)))[0] ?? null
    },
    async findMessages(ids) {
      return ids.length ? db.select().from(chatMessages).where(inArray(chatMessages.id, ids)) : []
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
      return db
        .select(getTableColumns(chatMessages))
        .from(chatMessages)
        .innerJoin(
          chatConversations,
          and(eq(chatConversations.id, chatMessages.conversationId), eq(chatConversations.lastSeq, chatMessages.seq)),
        )
        .where(inArray(chatConversations.id, conversationIds))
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
