// src/sedim/chat/db.ts
// The chat queries, written with Prisma.

import type { ChatDb, ChatFile, Conversation, Member, Message, Reaction } from './types.js'
// #if push
import type { PushDevice } from './types.js'
// #endif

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
  $transaction(writes: Promise<unknown>[]): Promise<unknown>
  chatConversation: Model
  chatMember: Model
  chatMessage: Model
  chatBlock: Model
  chatReaction: Model
  chatFile: Model
  // #if push
  chatPushDevice: Model
  // #endif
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
  const { chatConversation, chatMember, chatMessage, chatBlock, chatReaction, chatFile } = client as ChatPrisma
  // #if push
  const { chatPushDevice } = client as ChatPrisma
  // #endif
  const conversation = (where: Where) => chatConversation.findUnique({ where }) as Promise<Conversation | null>

  async function setRead(conversationId: string, userId: string, seq: number): Promise<void> {
    await chatMember.updateMany({ where: { conversationId, userId, lastReadSeq: { lt: seq } }, data: { lastReadSeq: seq } })
  }

  async function findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null> {
    return (await chatMessage.findUnique({
      where: { conversationId_senderId_clientId: { conversationId, senderId, clientId } },
    })) as Message | null
  }

  // Messages of one conversation go one by one, so only another server can take the same number
  const last = new Map<string, Promise<unknown>>()
  function inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (last.get(key) ?? Promise.resolve()).then(work, work)
    last.set(key, run)
    const forget = () => void (last.get(key) === run && last.delete(key))
    run.then(forget, forget)
    return run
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
      const { conversationId, senderId, clientId } = draft
      const seq = await inOrder(conversationId, async () => {
        for (let tries = 1; ; tries++) {
          const seq = ((await conversation({ id: conversationId }))?.lastSeq ?? 0) + 1
          try {
            // together, so a crash or a copy never leaves a number without a message
            await (client as ChatPrisma).$transaction([
              chatConversation.update({ where: { id: conversationId }, data: { lastSeq: seq, updatedAt: new Date() } }),
              chatMessage.create({ data: { ...draft, seq } }),
            ])
            return seq
          } catch (err) {
            if (await findSent(conversationId, senderId, clientId)) return null
            // another server took this number (P2002) or was writing (P2034)
            if (tries === 50 || !['P2002', 'P2034'].includes((err as { code?: string }).code ?? '')) throw err
          }
        }
      })
      if (seq === null) return null
      await setRead(draft.conversationId, draft.senderId, seq)
      return seq
    },
    async findMessages(ids) {
      return (await chatMessage.findMany({ where: { id: { in: ids } } })) as Message[]
    },
    async findMessage(id) {
      return (await chatMessage.findUnique({ where: { id } })) as Message | null
    },
    findSent,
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

    // shortcut: reads every message of the user's conversations, add a full-text index at some 100,000 per person
    async searchMessages(userId, text, { conversationId, before, limit }) {
      return (await chatMessage.findMany({
        where: {
          conversation: { members: { some: { userId } } },
          deletedAt: null,
          ...(conversationId !== undefined && { conversationId }),
          ...(before && { createdAt: { lt: before } }),
          body: {
            contains: text,
            // #if postgres
            mode: 'insensitive',
            // #endif
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      })) as Message[]
    },

    // encoded, because to MySQL all emoji are the same in the tables Prisma makes
    async addReaction(reaction) {
      await insert(chatReaction, { ...reaction, emoji: encodeURIComponent(reaction.emoji) })
    },
    async removeReaction({ messageId, userId, emoji }) {
      await chatReaction.deleteMany({ where: { messageId, userId, emoji: encodeURIComponent(emoji) } })
    },
    async listReactions(messageIds) {
      const rows = (await chatReaction.findMany({ where: { messageId: { in: messageIds } } })) as Reaction[]
      return rows.map(row => ({ ...row, emoji: decodeURIComponent(row.emoji) }))
    },

    async addFile(file) {
      await chatFile.create({ data: file })
    },
    async findFile(id) {
      return (await chatFile.findUnique({ where: { id } })) as ChatFile | null
    },
    async listFiles(messageIds) {
      return (await chatFile.findMany({ where: { messageId: { in: messageIds } } })) as ChatFile[]
    },
    async listUploads(uploaderId, unsentBefore) {
      if (!unsentBefore) return (await chatFile.findMany({ where: { uploaderId } })) as ChatFile[]
      // sending may have failed after the file was tied to its message
      // shortcut: such files are found for 30 days, so this never reads everything a person sent. Older ones need a relation to the message
      const recent = { gt: new Date(unsentBefore.getTime() - 30 * 86_400_000) }
      const files = (await chatFile.findMany({
        where: { uploaderId, createdAt: { lt: unsentBefore }, OR: [{ messageId: null }, { createdAt: recent }] },
      })) as ChatFile[]
      const ids = files.flatMap(f => f.messageId ?? [])
      const sent = (await chatMessage.findMany({ where: { id: { in: ids } } })) as Message[]
      return files.filter(f => !sent.some(m => m.id === f.messageId))
    },
    async attachFiles(ids, { id: messageId, conversationId, senderId }) {
      await chatFile.updateMany({ where: { id: { in: ids }, uploaderId: senderId, conversationId, OR: [{ messageId: null }, { messageId }] }, data: { messageId } })
      // not the count of the update: MySQL leaves out rows that were tied to it before
      return ((await chatFile.findMany({ where: { id: { in: ids }, messageId } })) as ChatFile[]).length
    },
    async detachFiles(messageId) {
      await chatFile.updateMany({ where: { messageId }, data: { messageId: null } })
    },
    async removeFiles(ids) {
      await chatFile.deleteMany({ where: { id: { in: ids } } })
    },

    // #if push
    async savePushDevice(device) {
      await chatPushDevice.deleteMany({ where: { endpoint: device.endpoint } })
      await insert(chatPushDevice, device)
    },
    async removePushDevice(endpoint) {
      await chatPushDevice.deleteMany({ where: { endpoint } })
    },
    async listPushDevices(userIds) {
      return (await chatPushDevice.findMany({ where: { userId: { in: userIds } } })) as PushDevice[]
    },

    // #endif
    async erasePerson(userId) {
      // #if push
      await chatPushDevice.deleteMany({ where: { userId } })
      // #endif
      await chatMessage.updateMany({ where: { senderId: userId, deletedAt: null }, data: { body: '', deletedAt: new Date() } })
      await chatReaction.deleteMany({ where: { userId } })
      await chatBlock.deleteMany({ where: { OR: [{ blockerId: userId }, { blockedId: userId }] } })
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
