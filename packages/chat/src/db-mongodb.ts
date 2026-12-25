// src/sedim/chat/db.ts
// The chat queries, for MongoDB. They need no replica set.

import type { Collection, Db } from 'mongodb'
import type { ChatDb, ChatFile, Conversation, Member, Message, Reaction } from './types.js'
// #if push
import type { PushDevice } from './types.js'
// #endif

const plain = { projection: { _id: 0 } } as const
const isDuplicate = (err: unknown) => (err as { code?: unknown }).code === 11000

export function createChatDb(db: Db): ChatDb {
  const conversations = db.collection<Conversation>('chat_conversations')
  const members = db.collection<Member>('chat_members')
  const messages = db.collection<Message>('chat_messages')
  const reactions = db.collection<Reaction>('chat_reactions')
  const files = db.collection<ChatFile>('chat_files')
  const blocks = db.collection<{ blockerId: string; blockedId: string }>('chat_blocks')
  // #if push
  const pushDevices = db.collection<PushDevice>('chat_push_devices')
  // #endif

  async function createIndexes(): Promise<void> {
    const unique = { unique: true }
    await Promise.all([
      conversations.createIndex({ id: 1 }, unique),
      // groups have no key, and may be many
      conversations.createIndex({ directKey: 1 }, { unique: true, partialFilterExpression: { directKey: { $type: 'string' } } }),
      members.createIndex({ conversationId: 1, userId: 1 }, unique),
      members.createIndex({ userId: 1 }),
      messages.createIndex({ id: 1 }, unique),
      messages.createIndex({ conversationId: 1, seq: 1 }, unique),
      messages.createIndex({ conversationId: 1, senderId: 1, clientId: 1 }, unique),
      messages.createIndex({ senderId: 1 }),
      reactions.createIndex({ messageId: 1, userId: 1, emoji: 1 }, unique),
      reactions.createIndex({ userId: 1 }),
      files.createIndex({ id: 1 }, unique),
      files.createIndex({ messageId: 1 }),
      files.createIndex({ uploaderId: 1 }),
      blocks.createIndex({ blockerId: 1, blockedId: 1 }, unique),
      blocks.createIndex({ blockedId: 1 }),
      // #if push
      pushDevices.createIndex({ endpoint: 1 }, unique),
      pushDevices.createIndex({ userId: 1 }),
      // #endif
    ])
  }

  // The indexes keep rows unique, so nothing is added before they are there. If it fails, the next insert tries again
  let indexes: Promise<void> | undefined
  /** Returns false if the row exists already. */
  async function insert<T extends object>(collection: Collection<T>, row: T): Promise<boolean> {
    indexes ??= createIndexes().catch(err => {
      indexes = undefined
      throw err
    })
    await indexes
    try {
      // a copy, because the driver adds an _id to what it stores
      await collection.insertOne({ ...row } as Parameters<typeof collection.insertOne>[0])
      return true
    } catch (err) {
      if (isDuplicate(err)) return false
      throw err
    }
  }

  async function setRead(conversationId: string, userId: string, seq: number): Promise<void> {
    await members.updateOne({ conversationId, userId }, { $max: { lastReadSeq: seq } })
  }

  async function follow({ conversationId, senderId, seq, createdAt }: Pick<Message, 'conversationId' | 'senderId' | 'seq' | 'createdAt'>): Promise<void> {
    await conversations.updateOne({ id: conversationId }, { $max: { lastSeq: seq, updatedAt: createdAt } })
    await setRead(conversationId, senderId, seq)
  }

  /** Asked when a message is sent again, so it also finishes a send that a crash cut in half. */
  async function findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null> {
    const sent = await messages.findOne({ conversationId, senderId, clientId }, plain)
    if (sent) await follow(sent)
    return sent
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
    async createConversation(conversation) {
      await insert(conversations, conversation)
    },
    findConversation: id => conversations.findOne({ id }, plain),
    findDirect: directKey => conversations.findOne({ directKey }, plain),
    async listConversations(userId, before, limit) {
      const own = await members.distinct('conversationId', { userId })
      return conversations
        .find({ id: { $in: own }, ...(before && { updatedAt: { $lt: before } }) }, plain)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .toArray()
    },

    async addMembers(rows) {
      for (const row of rows) await insert(members, row)
    },
    async removeMember(conversationId, userId) {
      await members.deleteOne({ conversationId, userId })
    },
    async setOwner(conversationId, userId) {
      await members.updateOne({ conversationId, userId }, { $set: { role: 'owner' } })
    },
    findMember: (conversationId, userId) => members.findOne({ conversationId, userId }, plain),
    listMembers: conversationIds => members.find({ conversationId: { $in: conversationIds } }, plain).toArray(),
    setRead,

    async addMessage(draft) {
      const { conversationId, senderId, clientId } = draft
      return inOrder(conversationId, async () => {
        for (let tries = 1; ; tries++) {
          // The message itself takes the number, and the conversation follows. After a crash in between,
          // the sender's next try or the next message brings the conversation up to date
          const [newest] = await messages.find({ conversationId }, plain).sort({ seq: -1 }).limit(1).toArray()
          const seq = (newest?.seq ?? 0) + 1
          if (await insert(messages, { ...draft, seq })) {
            await follow({ ...draft, seq })
            return seq
          }
          if (await findSent(conversationId, senderId, clientId)) return null
          // another server took this number
          if (tries === 50) throw new Error('Too many messages at once')
        }
      })
    },
    findMessages: ids => messages.find({ id: { $in: ids } }, plain).toArray(),
    findMessage: id => messages.findOne({ id }, plain),
    findSent,
    async listMessages(conversationId, { after, before, limit }) {
      const range = { ...(after !== undefined && { $gt: after }), ...(before !== undefined && { $lt: before }) }
      const rows = await messages
        .find({ conversationId, ...(Object.keys(range).length > 0 && { seq: range }) }, plain)
        .sort({ seq: after === undefined ? -1 : 1 })
        .limit(limit)
        .toArray()
      return after === undefined ? rows.reverse() : rows
    },
    async listLastMessages(rows) {
      if (rows.length === 0) return []
      return messages.find({ $or: rows.map(c => ({ conversationId: c.id, seq: c.lastSeq })) }, plain).toArray()
    },
    async updateMessage(id, { body, editedAt, deletedAt }) {
      await messages.updateOne({ id, deletedAt: null }, { $set: { body, editedAt, deletedAt } })
    },

    // shortcut: reads every message of the user's conversations, add a text index at some 100,000 per person
    async searchMessages(userId, text, { conversationId, before, limit }) {
      const own = await members.find({ userId, ...(conversationId !== undefined && { conversationId }) }, plain).toArray()
      if (own.length === 0) return []
      return messages
        .find(
          {
            $or: own.map(member => ({ conversationId: member.conversationId, seq: { $gt: member.joinedSeq } })),
            deletedAt: null,
            ...(before && { createdAt: { $lt: before } }),
            body: { $regex: text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), $options: 'i' },
          },
          plain,
        )
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
    },

    async addReaction(reaction) {
      await insert(reactions, reaction)
    },
    async removeReaction({ messageId, userId, emoji }) {
      await reactions.deleteOne({ messageId, userId, emoji })
    },
    listReactions: messageIds => reactions.find({ messageId: { $in: messageIds } }, plain).toArray(),

    async addFile(file) {
      await insert(files, file)
    },
    findFile: id => files.findOne({ id }, plain),
    listFiles: messageIds => files.find({ messageId: { $in: messageIds } }, plain).toArray(),
    async listUploads(uploaderId, unsentBefore) {
      const uploads = await files.find({ uploaderId, ...(unsentBefore && { createdAt: { $lt: unsentBefore } }) }, plain).toArray()
      if (!unsentBefore) return uploads
      // sending may have failed after the file was tied to its message
      const sent = new Set(await messages.distinct('id', { id: { $in: uploads.flatMap(file => file.messageId ?? []) } }))
      return uploads.filter(file => file.messageId === null || !sent.has(file.messageId))
    },
    async attachFiles(ids, { id: messageId, conversationId, senderId }) {
      const own = { id: { $in: ids }, uploaderId: senderId, conversationId, messageId: { $in: [null, messageId] } }
      return (await files.updateMany(own, { $set: { messageId } })).matchedCount
    },
    async detachFiles(messageId) {
      await files.updateMany({ messageId }, { $set: { messageId: null } })
    },
    async removeFiles(ids) {
      await files.deleteMany({ id: { $in: ids } })
    },

    // #if push
    async savePushDevice(device) {
      if (!(await insert(pushDevices, device))) await pushDevices.updateOne({ endpoint: device.endpoint }, { $set: device })
    },
    async removePushDevice(endpoint) {
      await pushDevices.deleteOne({ endpoint })
    },
    listPushDevices: userIds => pushDevices.find({ userId: { $in: userIds } }, plain).toArray(),

    // #endif
    async erasePerson(userId) {
      // #if push
      await pushDevices.deleteMany({ userId })
      // #endif
      await messages.updateMany({ senderId: userId, deletedAt: null }, { $set: { body: '', deletedAt: new Date() } })
      await reactions.deleteMany({ userId })
      await blocks.deleteMany({ $or: [{ blockerId: userId }, { blockedId: userId }] })
    },

    async block(blockerId, blockedId) {
      await insert(blocks, { blockerId, blockedId })
    },
    async unblock(blockerId, blockedId) {
      await blocks.deleteOne({ blockerId, blockedId })
    },
    listBlocked: blockerId => blocks.distinct('blockedId', { blockerId }),
    async isBlocked(a, b) {
      return (await blocks.countDocuments({ $or: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] })) > 0
    },
  }
}
