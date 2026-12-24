// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus.js'
import type { ChatDb, ChatEvent, Conversation, Member, Message } from './types.js'

export const MAX_MESSAGE_LENGTH = 4000
export const MAX_TITLE_LENGTH = 100
export const MAX_MEMBERS = 256
export const PAGE_SIZE = 50
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
export const MAX_SHARED_READS = 20

export interface ChatPerson {
  id: string
  name: string
}

export interface ChatServiceConfig {
  db: ChatDb
  bus: Bus
  findUserById(id: string): Promise<ChatPerson | null>
  findUserByEmail(email: string): Promise<ChatPerson | null>
  /** Counts one use and returns false when it is over the limit. */
  limit(key: string, max: number, windowMs: number): Promise<boolean>
}

export class ChatError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code)
  }
}

export interface ConversationView {
  id: string
  title: string | null
  isDirect: boolean
  lastSeq: number
  updatedAt: Date
  unread: number
  members: Pick<Member, 'userId' | 'name' | 'role' | 'lastReadSeq'>[]
  lastMessage: Message | null
}

const MINUTE = 60_000
// Outsiders get the same answer for a conversation that exists and one that does not.
const notFound = () => new ChatError(404, 'not-found')

function cleanText(value: unknown, max: number, code: string): string {
  // Postgres cannot store the zero character
  const text = typeof value === 'string' ? value.replaceAll('\0', '').trim() : ''
  if (!text) throw new ChatError(400, code)
  if (text.length > max) throw new ChatError(413, 'too-long')
  return text
}

/** A deleted message keeps its number, so others see that something was removed, but not what. */
const visible = (message: Message): Message => (message.deletedAt ? { ...message, body: '' } : message)

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  async function memberOf(userId: string, conversationId: string) {
    const [member, conversation] = await Promise.all([
      db.findMember(conversationId, userId),
      db.findConversation(conversationId),
    ])
    if (!member || !conversation) throw notFound()
    return { member, conversation }
  }

  async function groupOwnedBy(userId: string, conversationId: string): Promise<Conversation> {
    const { member, conversation } = await memberOf(userId, conversationId)
    if (conversation.directKey || member.role !== 'owner') throw new ChatError(403, 'not-allowed')
    return conversation
  }

  async function limited(key: string, max: number, windowMs: number): Promise<void> {
    if (!(await limit(key, max, windowMs))) throw new ChatError(429, 'rate-limited')
  }

  async function tell(conversationId: string, event: ChatEvent): Promise<void> {
    const members = await db.listMembers([conversationId])
    // people who joined later must not receive an older message when it is edited
    const allowed = 'message' in event ? members.filter(m => m.joinedSeq < event.message.seq) : members
    await bus.publish(allowed.map(m => m.userId), event)
  }

  async function invited(userId: string, email: unknown): Promise<ChatPerson> {
    // also slows down testing which addresses have an account
    await limited(`invite:${userId}`, 100, 60 * MINUTE)
    const person = typeof email === 'string' ? await findUserByEmail(email.trim().toLowerCase()) : null
    // someone who blocked you looks the same as someone who does not exist
    if (!person || person.id === userId || (await db.isBlocked(userId, person.id))) throw new ChatError(404, 'user-not-found')
    return person
  }

  async function view(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const [members, messages] = await Promise.all([
      db.listMembers(conversations.map(c => c.id)),
      db.listLastMessages(conversations),
    ])
    return conversations.map(c => {
      const own = members.filter(m => m.conversationId === c.id)
      const me = own.find(m => m.userId === userId)
      const last = messages.find(m => m.conversationId === c.id)
      return {
        id: c.id,
        title: c.title,
        isDirect: c.directKey !== null,
        lastSeq: c.lastSeq,
        updatedAt: c.updatedAt,
        unread: Math.max(0, c.lastSeq - (me?.lastReadSeq ?? 0)),
        members: own.map(({ userId, name, role, lastReadSeq }) => ({ userId, name, role, lastReadSeq })),
        lastMessage: last && last.seq > (me?.joinedSeq ?? 0) ? visible(last) : null,
      }
    })
  }

  return {
    async listConversations(userId: string, before?: Date): Promise<ConversationView[]> {
      return view(userId, await db.listConversations(userId, before, PAGE_SIZE))
    },

    async getConversation(userId: string, conversationId: string): Promise<ConversationView> {
      const { conversation } = await memberOf(userId, conversationId)
      return (await view(userId, [conversation]))[0]!
    },

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(userId: string, input: { emails?: unknown; title?: unknown }): Promise<ConversationView> {
      const emails = Array.isArray(input.emails) ? [...new Set(input.emails)] : []
      if (emails.length === 0 || emails.length >= MAX_MEMBERS) throw new ChatError(400, 'emails-required')
      const isDirect = emails.length === 1 && input.title === undefined
      const title = isDirect ? null : cleanText(input.title, MAX_TITLE_LENGTH, 'title-required')
      const me = await findUserById(userId)
      if (!me) throw notFound()
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(userId, email))

      const directKey = isDirect ? [userId, others[0]!.id].sort().join(':') : null
      const now = new Date()
      let conversation = directKey ? await db.findDirect(directKey) : null
      const isNew = !conversation
      if (!conversation) {
        const created = { id: crypto.randomUUID(), title, directKey, lastSeq: 0, createdAt: now, updatedAt: now }
        await db.createConversation(created)
        // both people may have started it at the same moment, and then the first one counts
        conversation = directKey ? await db.findDirect(directKey) : created
        if (!conversation) throw new Error('Conversation was not stored')
      }
      const { id: conversationId } = conversation
      await db.addMembers(
        [me, ...others].map(({ id, name }) => ({
          conversationId,
          userId: id,
          name,
          role: id === userId && !isDirect ? 'owner' : 'member',
          joinedSeq: 0,
          lastReadSeq: 0,
        })),
      )
      if (isNew) await tell(conversationId, { type: 'conversation', conversationId })
      return (await view(userId, [conversation]))[0]!
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      const { lastSeq } = await groupOwnedBy(userId, conversationId)
      const person = await invited(userId, email)
      if ((await db.listMembers([conversationId])).length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
      await db.addMembers([
        { conversationId, userId: person.id, name: person.name, role: 'member', joinedSeq: lastSeq, lastReadSeq: lastSeq },
      ])
      await tell(conversationId, { type: 'conversation', conversationId })
    },

    /** Owners remove others. Everyone can leave a group. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      const { member, conversation } = await memberOf(userId, conversationId)
      if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
      await db.removeMember(conversationId, targetId)
      const rest = await db.listMembers([conversationId])
      // a group without an owner could never change its members again
      if (rest.length > 0 && !rest.some(m => m.role === 'owner')) await db.setOwner(conversationId, rest[0]!.userId)
      await bus.publish([targetId], { type: 'left', conversationId })
      await bus.publish(rest.map(m => m.userId), { type: 'conversation', conversationId })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<Message[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      return messages.filter(m => m.seq > member.joinedSeq).map(visible)
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown }): Promise<Message> {
      const body = cleanText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId } = input
      if (typeof clientId !== 'string' || !/^[\w-]{8,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      const { conversation } = await memberOf(userId, conversationId)

      // a retry after a lost answer must not count, fail or send twice
      const earlier = await db.findSent(conversationId, userId, clientId)
      if (earlier) return visible(earlier)

      await limited(`send:${userId}`, 60, MINUTE)
      if (conversation.directKey) {
        const [a, b] = conversation.directKey.split(':') as [string, string]
        if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
      }
      const message: Message = {
        id: crypto.randomUUID(),
        conversationId,
        seq: await db.nextSeq(conversationId),
        senderId: userId,
        clientId,
        body,
        createdAt: new Date(),
        editedAt: null,
        deletedAt: null,
      }
      if (!(await db.insertMessage(message))) return visible((await db.findSent(conversationId, userId, clientId))!)
      await db.setRead(conversationId, userId, message.seq)
      await tell(conversationId, { type: 'message', message })
      return message
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<Message> {
      const text = cleanText(body, MAX_MESSAGE_LENGTH, 'body-required')
      const message = await db.findMessage(messageId)
      if (!message) throw notFound()
      await memberOf(userId, message.conversationId)
      if (message.senderId !== userId || message.deletedAt) throw new ChatError(403, 'not-allowed')
      await limited(`send:${userId}`, 60, MINUTE)
      const changed = { ...message, body: text, editedAt: new Date() }
      await db.updateMessage(messageId, changed)
      await tell(message.conversationId, { type: 'message-changed', message: changed })
      return changed
    },

    /** Senders delete their own messages, group owners any. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<Message> {
      const message = await db.findMessage(messageId)
      if (!message) throw notFound()
      const { member } = await memberOf(userId, message.conversationId)
      if (message.senderId !== userId && member.role !== 'owner') throw new ChatError(403, 'not-allowed')
      const changed = { ...message, body: '', deletedAt: message.deletedAt ?? new Date() }
      await db.updateMessage(messageId, changed)
      await tell(message.conversationId, { type: 'message-changed', message: changed })
      return changed
    },

    async markRead(userId: string, conversationId: string, seq: unknown): Promise<void> {
      if (!Number.isSafeInteger(seq)) throw new ChatError(400, 'seq-required')
      const { member, conversation } = await memberOf(userId, conversationId)
      const upTo = Math.min(seq as number, conversation.lastSeq)
      if (upTo <= member.lastReadSeq) return
      await db.setRead(conversationId, userId, upTo)
      const members = await db.listMembers([conversationId])
      // the reader's other tabs always need it, to clear their unread mark
      const audience = members.length > MAX_SHARED_READS ? [userId] : members.map(m => m.userId)
      await bus.publish(audience, { type: 'read', conversationId, userId, seq: upTo })
    },

    async typing(userId: string, conversationId: string): Promise<void> {
      await memberOf(userId, conversationId)
      // over the limit it is dropped without an error, because nobody misses it
      if (await limit(`typing:${userId}`, 40, MINUTE)) await tell(conversationId, { type: 'typing', conversationId, userId })
    },

    listBlocked: (userId: string) => db.listBlocked(userId),

    async block(userId: string, targetId: unknown): Promise<void> {
      if (typeof targetId !== 'string' || targetId === userId || !(await findUserById(targetId))) throw new ChatError(404, 'user-not-found')
      await db.block(userId, targetId)
    },

    unblock: (userId: string, targetId: string) => db.unblock(userId, targetId),
  }
}

export type ChatService = ReturnType<typeof createChatService>
