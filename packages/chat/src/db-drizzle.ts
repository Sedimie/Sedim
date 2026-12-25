// src/sedim/chat/db.ts
// The chat queries, written with Drizzle.

import { and, asc, type Column, desc, eq, getTableColumns, gt, inArray, isNull, lt, notExists, or, type SQL, sql } from 'drizzle-orm'
import { chatBlocks, chatConversations, chatFiles, chatMembers, chatMessages, chatReactions, type Db } from './schema.js'
// #if push
import { chatPushDevices } from './schema.js'
// #endif
import type { ChatDb } from './types.js'

// MySQL has its own way for two things: it does not know `onConflict`, and it counts the changed rows instead of returning them
interface Insert {
  onConflictDoNothing?(): PromiseLike<unknown>
  onDuplicateKeyUpdate?(change: { set: object }): PromiseLike<unknown>
}
interface Update extends PromiseLike<unknown> {
  returning?(): PromiseLike<unknown[]>
}

/** Leaves a row that is there already as it is. */
async function ifNew(insert: Insert, column: Record<string, Column>): Promise<void> {
  await (insert.onConflictDoNothing?.() ?? insert.onDuplicateKeyUpdate!({ set: column }))
}

async function countChanged(update: Update): Promise<number> {
  if (update.returning) return (await update.returning()).length
  const [result] = (await update) as [{ affectedRows: number }]
  return result.affectedRows
}

export function createChatDb(db: Db): ChatDb {
  const memberIs = (conversationId: string, userId: string) =>
    and(eq(chatMembers.conversationId, conversationId), eq(chatMembers.userId, userId))

  const readUpTo = (conversationId: string, userId: string, seq: number | SQL<number>) =>
    db
      .update(chatMembers)
      .set({ lastReadSeq: seq })
      .where(and(memberIs(conversationId, userId), lt(chatMembers.lastReadSeq, seq)))

  // #if sqlite | postgres | unknown
  // libSQL, D1 and Neon can run several statements as one write, which matters on a disk. Others run them one by one
  const batch = (db as { batch?: (queries: unknown[]) => Promise<unknown[]> }).batch?.bind(db)
  // #endif

  async function findSent(conversationId: string, senderId: string, clientId: string) {
    const rows = await db
      .select()
      .from(chatMessages)
      .where(
        and(eq(chatMessages.conversationId, conversationId), eq(chatMessages.senderId, senderId), eq(chatMessages.clientId, clientId)),
      )
    return rows[0] ?? null
  }

  return {
    async createConversation(conversation) {
      await ifNew(db.insert(chatConversations).values(conversation), { id: chatConversations.id })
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
      await ifNew(db.insert(chatMembers).values(members), { userId: chatMembers.userId })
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
      await readUpTo(conversationId, userId, seq)
    },

    async addMessage(draft) {
      const { conversationId, senderId, clientId } = draft
      // #if sqlite | postgres | unknown
      const number = db
        .update(chatConversations)
        .set({ lastSeq: sql`${chatConversations.lastSeq} + 1`, updatedAt: new Date() })
        .where(eq(chatConversations.id, conversationId))
        .returning({ seq: chatConversations.lastSeq })

      // better-sqlite3, one process on one file
      if (!batch && 'run' in db) {
        const seq = (await number)[0]?.seq
        if (seq === undefined) throw new Error('Conversation is gone')
        const added = await db.insert(chatMessages).values({ ...draft, seq }).onConflictDoNothing().returning({ id: chatMessages.id })
        if (!added[0]) return null
        await readUpTo(conversationId, senderId, seq)
        return seq
      }
      const seq = sql<number>`(select ${chatConversations.lastSeq} from ${chatConversations} where ${chatConversations.id} = ${conversationId})`
      try {
        if (!batch) {
          // Postgres: number and message in one statement, so a crash or a copy never leaves a number without a message
          const add = db.insert(chatMessages).values({ ...draft, seq: sql`(select last_seq from next)` })
          await (db as unknown as { execute(query: SQL): Promise<unknown> }).execute(sql`with next as (${number.getSQL()}) ${add.getSQL()}`)
          const { seq } = (await findSent(conversationId, senderId, clientId))!
          await readUpTo(conversationId, senderId, seq)
          return seq
        }
        const [rows] = await batch([number, db.insert(chatMessages).values({ ...draft, seq }), readUpTo(conversationId, senderId, seq)])
        return (rows as { seq: number }[])[0]!.seq
      } catch (err) {
        if (await findSent(conversationId, senderId, clientId)) return null
        throw err
      }
      // #endif
      // #if mysql
      for (let tries = 1; ; tries++) {
        try {
          // together, so a crash or a copy never leaves a number without a message
          return await db.transaction(async tx => {
            const inConversation = eq(chatConversations.id, conversationId)
            // this waits until nobody else is adding to the conversation
            await tx.update(chatConversations).set({ lastSeq: sql`${chatConversations.lastSeq} + 1`, updatedAt: new Date() }).where(inConversation)
            const [conversation] = await tx.select({ seq: chatConversations.lastSeq }).from(chatConversations).where(inConversation)
            if (!conversation) throw new Error('Conversation is gone')
            const { seq } = conversation
            await tx.insert(chatMessages).values({ ...draft, seq })
            await tx.update(chatMembers).set({ lastReadSeq: seq }).where(memberIs(conversationId, senderId))
            return seq
          })
        } catch (err) {
          if (await findSent(conversationId, senderId, clientId)) return null
          // two writes waited for each other, and MySQL ended this one
          const { code, cause } = err as { code?: string; cause?: { code?: string } }
          if (tries === 5 || (cause?.code ?? code) !== 'ER_LOCK_DEADLOCK') throw err
        }
      }
      // #endif
    },
    async findMessages(ids) {
      return db.select().from(chatMessages).where(inArray(chatMessages.id, ids))
    },
    async findMessage(id) {
      return (await db.select().from(chatMessages).where(eq(chatMessages.id, id)))[0] ?? null
    },
    findSent,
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

    // shortcut: reads every message of the user's conversations, add a full-text index at some 100,000 per person
    async searchMessages(userId, text, { conversationId, before, limit }) {
      const pattern = `%${text.replace(/[!%_]/g, '!$&')}%`
      return db
        .select(getTableColumns(chatMessages))
        .from(chatMessages)
        .innerJoin(chatMembers, and(eq(chatMembers.conversationId, chatMessages.conversationId), eq(chatMembers.userId, userId)))
        .where(
          and(
            gt(chatMessages.seq, chatMembers.joinedSeq),
            isNull(chatMessages.deletedAt),
            conversationId === undefined ? undefined : eq(chatMessages.conversationId, conversationId),
            before && lt(chatMessages.createdAt, before),
            sql`lower(${chatMessages.body}) like lower(${pattern}) escape '!'`,
          ),
        )
        .orderBy(desc(chatMessages.createdAt))
        .limit(limit)
    },

    async addReaction(reaction) {
      await ifNew(db.insert(chatReactions).values(reaction), { userId: chatReactions.userId })
    },
    async removeReaction({ messageId, userId, emoji }) {
      await db
        .delete(chatReactions)
        .where(and(eq(chatReactions.messageId, messageId), eq(chatReactions.userId, userId), eq(chatReactions.emoji, emoji)))
    },
    async listReactions(messageIds) {
      return db.select().from(chatReactions).where(inArray(chatReactions.messageId, messageIds))
    },

    async addFile(file) {
      await db.insert(chatFiles).values(file)
    },
    async findFile(id) {
      return (await db.select().from(chatFiles).where(eq(chatFiles.id, id)))[0] ?? null
    },
    async listFiles(messageIds) {
      return db.select().from(chatFiles).where(inArray(chatFiles.messageId, messageIds))
    },
    async listUploads(uploaderId, unsentBefore) {
      // sending may have failed after the file was tied to its message
      const isSent = db.select({ id: chatMessages.id }).from(chatMessages).where(eq(chatMessages.id, chatFiles.messageId))
      const unsent = unsentBefore && and(lt(chatFiles.createdAt, unsentBefore), notExists(isSent))
      return db.select().from(chatFiles).where(and(eq(chatFiles.uploaderId, uploaderId), unsent))
    },
    async attachFiles(ids, { id: messageId, conversationId, senderId }) {
      const own = and(eq(chatFiles.uploaderId, senderId), eq(chatFiles.conversationId, conversationId), or(isNull(chatFiles.messageId), eq(chatFiles.messageId, messageId)))
      return countChanged(db.update(chatFiles).set({ messageId }).where(and(inArray(chatFiles.id, ids), own)))
    },
    async detachFiles(messageId) {
      await db.update(chatFiles).set({ messageId: null }).where(eq(chatFiles.messageId, messageId))
    },
    async removeFiles(ids) {
      await db.delete(chatFiles).where(inArray(chatFiles.id, ids))
    },

    // #if push
    async savePushDevice(device) {
      await ifNew(db.insert(chatPushDevices).values(device), { endpoint: chatPushDevices.endpoint })
      await db.update(chatPushDevices).set(device).where(eq(chatPushDevices.endpoint, device.endpoint))
    },
    async removePushDevice(endpoint) {
      await db.delete(chatPushDevices).where(eq(chatPushDevices.endpoint, endpoint))
    },
    async listPushDevices(userIds) {
      return db.select().from(chatPushDevices).where(inArray(chatPushDevices.userId, userIds))
    },

    // #endif
    async erasePerson(userId) {
      // #if push
      await db.delete(chatPushDevices).where(eq(chatPushDevices.userId, userId))
      // #endif
      await db.update(chatMessages).set({ body: '', deletedAt: new Date() }).where(and(eq(chatMessages.senderId, userId), isNull(chatMessages.deletedAt)))
      await db.delete(chatReactions).where(eq(chatReactions.userId, userId))
      await db.delete(chatBlocks).where(or(eq(chatBlocks.blockerId, userId), eq(chatBlocks.blockedId, userId)))
    },

    async block(blockerId, blockedId) {
      await ifNew(db.insert(chatBlocks).values({ blockerId, blockedId }), { blockedId: chatBlocks.blockedId })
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
