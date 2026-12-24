// src/sedim/chat/db.ts
// The chat queries, written with Prisma.

import type { ChatDb, Conversation, Member, Message } from './types.js'

type Where = Record<string, unknown>
interface Model {
  create(args: { data: object }): Promise<unknown>
  findUnique(args: { where: Where }): Promise<unknown>
  findMany(args: { where: Where; orderBy?: object; take?: number }): Promise<unknown>
  update(args: { where: Where; data: object }): Promise<unknown>
  updateMany(args: { where: Where; data: object }): Promise<unknown>
  deleteMany(args: { where: Where }): Promise<unknown>
}

/** The part of your Prisma client used here. */
export interface ChatPrisma {
  chatConversation: Model
  chatMember: Model
  chatMessage: Model
  chatBlock: Model
}

/** Returns false if the row exists already. */
async function insert(model: Model, data: object): Promise<boolean> {
  try {
    await model.create({ data })
    return true
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') return false // unique value is taken
    throw err
  }
}

// your client is typed by your own schema, so its models are narrowed here once
export function createChatDb(client: object): ChatDb {
  const { chatConversation, chatMember, chatMessage, chatBlock } = client as ChatPrisma
  const conversation = (where: Where) => chatConversation.findUnique({ where }) as Promise<Conversation | null>

  async function setRead(conversationId: string, userId: string, seq: number): Promise<void> {
    await chatMember.updateMany({ where: { conversationId, userId, lastReadSeq: { lt: seq } }, data: { lastReadSeq: seq } })
  }

  return {
    async createConversation(data) {
      await insert(chatConversation, data)
    },
    findConversation: id => conversation({ id }),
    findDirect: directKey => conversation({ directKey }),
    async listConversations(userId, before, limit) {
      return (await chatConversation.findMany({
        where: { members: { some: { userId } }, ...(before && { updatedAt: { lt: before } }) },
        orderBy: { updatedAt: 'desc' },
        take: limit,
      })) as Conversation[]
    },

    async addMembers(members) {
      for (const member of members) await insert(chatMember, member)
    },
    async removeMember(conversationId, userId) {
      await chatMember.deleteMany({ where: { conversationId, userId } })
    },
    async setOwner(conversationId, userId) {
      await chatMember.updateMany({ where: { conversationId, userId }, data: { role: 'owner' } })
    },
    async findMember(conversationId, userId) {
      return (await chatMember.findUnique({ where: { conversationId_userId: { conversationId, userId } } })) as Member | null
    },
    async listMembers(conversationIds) {
      return (await chatMember.findMany({ where: { conversationId: { in: conversationIds } } })) as Member[]
    },
    setRead,
    async addMessage(draft) {
      const updated = await chatConversation.update({
        where: { id: draft.conversationId },
        data: { lastSeq: { increment: 1 }, updatedAt: new Date() },
      })
      const seq = (updated as Conversation).lastSeq
      if (!(await insert(chatMessage, { ...draft, seq }))) return null
      await setRead(draft.conversationId, draft.senderId, seq)
      return seq
    },
    async findMessages(ids) {
      return (await chatMessage.findMany({ where: { id: { in: ids } } })) as Message[]
    },
    async findMessage(id) {
      return (await chatMessage.findUnique({ where: { id } })) as Message | null
    },
    async findSent(conversationId, senderId, clientId) {
      return (await chatMessage.findUnique({
        where: { conversationId_senderId_clientId: { conversationId, senderId, clientId } },
      })) as Message | null
    },
    async listMessages(conversationId, { after, before, limit }) {
      const rows = (await chatMessage.findMany({
        where: { conversationId, seq: { ...(after !== undefined && { gt: after }), ...(before !== undefined && { lt: before }) } },
        orderBy: { seq: after === undefined ? 'desc' : 'asc' },
        take: limit,
      })) as Message[]
      return after === undefined ? rows.reverse() : rows
    },
    async listLastMessages(conversations) {
      return (await chatMessage.findMany({
        where: { OR: conversations.map(c => ({ conversationId: c.id, seq: c.lastSeq })) },
      })) as Message[]
    },
    async updateMessage(id, { body, editedAt, deletedAt }) {
      await chatMessage.updateMany({ where: { id, deletedAt: null }, data: { body, editedAt, deletedAt } })
    },

    async block(blockerId, blockedId) {
      await insert(chatBlock, { blockerId, blockedId })
    },
    async unblock(blockerId, blockedId) {
      await chatBlock.deleteMany({ where: { blockerId, blockedId } })
    },
    async listBlocked(blockerId) {
      return ((await chatBlock.findMany({ where: { blockerId } })) as { blockedId: string }[]).map(row => row.blockedId)
    },
    async isBlocked(a, b) {
      const where = { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] }
      return ((await chatBlock.findMany({ where, take: 1 })) as unknown[]).length > 0
    },
  }
}
