// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
import type { ChatDb, ChatEvent, Conversation, Member, Message, StoredMessage } from './types'

export const MAX_MESSAGE_LENGTH = 4000
export const MAX_TITLE_LENGTH = 100
export const MAX_MEMBERS = 256
export const PAGE_SIZE = 50
/** Messages and edits of one person. */
export const MAX_SENDS_PER_MINUTE = 120
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
export const MAX_SHARED_READS = 20

export interface ChatPerson {
  id: string
  name: string
  /** Of the email address. People only reach others with the same one. */
  domain: string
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

/** Returns the text as written, spaces included. Blank text counts as missing. */
function cleanText(value: unknown, max: number, code: string): string {
  // SQLite cuts text off at the zero character
  const text = typeof value === 'string' ? value.replaceAll('\0', '') : ''
  if (!text.trim()) throw new ChatError(400, code)
  // counts characters, so an emoji is not two
  if ([...text].length > max) throw new ChatError(413, 'too-long')
  return text
}

/** `quoted` is the message it answers. Text from before the viewer joined stays hidden in quotes too. */
function present({ replyToId, ...message }: StoredMessage, quoted: StoredMessage | undefined, joinedSeq: number): Message {
  const body = quoted && !quoted.deletedAt && quoted.seq > joinedSeq ? quoted.body : ''
  // a deleted message keeps its number, so others see that something was removed, but not what
  return { ...message, body: message.deletedAt ? '' : message.body, replyTo: replyToId ? { id: replyToId, body } : null }
}

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  // There is one server process, so this is enough to make changes to a conversation happen one after
  // another: numbers and events stay in order, and an edit cannot undo a deletion running at the same time.
  const queues = new Map<string, Promise<unknown>>()
  function inTurn<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
    const result = (queues.get(conversationId) ?? Promise.resolve()).then(work)
    const done: Promise<unknown> = result
      .catch(() => {})
      .then(() => {
        if (queues.get(conversationId) === done) queues.delete(conversationId)
      })
    queues.set(conversationId, done)
    return result
  }

  async function presentAll(messages: StoredMessage[], joinedSeq: (m: StoredMessage) => number): Promise<Message[]> {
    const quoted = await db.findMessages([...new Set(messages.flatMap(m => m.replyToId ?? []))])
    const byId = new Map(quoted.map(m => [m.id, m]))
    return messages.map(m => present(m, byId.get(m.replyToId ?? ''), joinedSeq(m)))
  }

  /** Sends a new or changed message to everyone who may see it, and returns it as `userId` sees it. */
  async function tellMessage(userId: string, type: 'message' | 'message-changed', message: StoredMessage): Promise<Message> {
    // people who joined later must not receive an older message when it is edited
    const members = (await db.listMembers([message.conversationId])).filter(m => m.joinedSeq < message.seq)
    const quoted = message.replyToId ? ((await db.findMessage(message.replyToId)) ?? undefined) : undefined
    // those who joined after the quoted message get it without the quoted text
    const sees = (m: Member) => !quoted || m.joinedSeq < quoted.seq
    for (const group of [members.filter(sees), members.filter(m => !sees(m))]) {
      if (group.length === 0) continue
      await bus.publish(group.map(m => m.userId), { type, message: present(message, quoted, group[0]!.joinedSeq) })
    }
    return present(message, quoted, members.find(m => m.userId === userId)?.joinedSeq ?? 0)
  }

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
    await bus.publish(members.map(m => m.userId), event)
  }

  async function person(userId: string): Promise<ChatPerson> {
    const found = await findUserById(userId)
    if (!found) throw notFound()
    return found
  }

  async function invited(me: ChatPerson, email: unknown): Promise<ChatPerson> {
    // also slows down testing which addresses have an account
    await limited(`invite:${me.id}`, 1000, 60 * MINUTE)
    const other = typeof email === 'string' ? await findUserByEmail(email.trim().toLowerCase()) : null
    // another company, or someone who blocked you, looks the same as someone who does not exist
    if (!other || other.id === me.id || !me.domain || other.domain !== me.domain || (await db.isBlocked(me.id, other.id))) {
      throw new ChatError(404, 'user-not-found')
    }
    return other
  }

  async function conversationOfMessage(messageId: string): Promise<string> {
    const message = await db.findMessage(messageId)
    if (!message) throw notFound()
    return message.conversationId
  }

  /** The user's own message, for changing it. Call inside the conversation's turn. */
  async function ownMessage(userId: string, messageId: string): Promise<StoredMessage> {
    const message = await db.findMessage(messageId)
    if (!message) throw notFound()
    const { member } = await memberOf(userId, message.conversationId)
    if (message.seq <= member.joinedSeq) throw notFound()
    if (message.senderId !== userId) throw new ChatError(403, 'not-allowed')
    return message
  }

  async function view(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const ids = conversations.map(c => c.id)
    const [members, newest, counts] = await Promise.all([db.listMembers(ids), db.listLastMessages(ids), db.countUnread(userId)])
    const joinedSeqs = new Map(members.filter(m => m.userId === userId).map(m => [m.conversationId, m.joinedSeq]))
    const joined = (m: StoredMessage) => joinedSeqs.get(m.conversationId) ?? 0
    const messages = await presentAll(newest.filter(m => m.seq > joined(m)), joined)
    return conversations.map(c => ({
      id: c.id,
      title: c.title,
      isDirect: c.directKey !== null,
      lastSeq: c.lastSeq,
      updatedAt: c.updatedAt,
      unread: counts.find(n => n.conversationId === c.id)?.unread ?? 0,
      members: members
        .filter(m => m.conversationId === c.id)
        .map(({ userId, name, role, lastReadSeq }) => ({ userId, name, role, lastReadSeq })),
      lastMessage: messages.find(m => m.conversationId === c.id) ?? null,
    }))
  }

  return {
    async listConversations(userId: string): Promise<ConversationView[]> {
      return view(userId, await db.listConversations(userId))
    },

    async getConversation(userId: string, conversationId: string): Promise<ConversationView> {
      const { conversation } = await memberOf(userId, conversationId)
      return (await view(userId, [conversation]))[0]!
    },

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(userId: string, input: { emails?: unknown; title?: unknown }): Promise<ConversationView> {
      const emails = Array.isArray(input.emails)
        ? [...new Set(input.emails.map((e: unknown) => (typeof e === 'string' ? e.trim().toLowerCase() : e)))]
        : []
      if (emails.length === 0 || emails.length >= MAX_MEMBERS) throw new ChatError(400, 'emails-required')
      const isDirect = emails.length === 1 && (input.title === undefined || input.title === null)
      const title = isDirect ? null : cleanText(input.title, MAX_TITLE_LENGTH, 'title-required').trim()
      const me = await person(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(me, email))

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

    addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      return inTurn(conversationId, async () => {
        const { lastSeq } = await groupOwnedBy(userId, conversationId)
        const other = await invited(await person(userId), email)
        const members = await db.listMembers([conversationId])
        if (members.some(m => m.userId === other.id)) return
        if (members.length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
        await db.addMembers([
          { conversationId, userId: other.id, name: other.name, role: 'member', joinedSeq: lastSeq, lastReadSeq: lastSeq },
        ])
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    /** Owners remove others. Everyone can leave a group. */
    removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      return inTurn(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
        if (!(await db.findMember(conversationId, targetId))) throw new ChatError(404, 'user-not-found')
        await db.removeMember(conversationId, targetId)
        const rest = await db.listMembers([conversationId])
        // a group without an owner could never change its members again
        if (rest.length > 0 && !rest.some(m => m.role === 'owner')) await db.setOwner(conversationId, rest[0]!.userId)
        await bus.publish([targetId], { type: 'left', conversationId })
        await bus.publish(rest.map(m => m.userId), { type: 'conversation', conversationId })
      })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<Message[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      return presentAll(messages.filter(m => m.seq > member.joinedSeq), () => member.joinedSeq)
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown; replyTo?: unknown }): Promise<Message> {
      const body = cleanText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId } = input
      const replyToId = input.replyTo ?? null
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      if (replyToId !== null && typeof replyToId !== 'string') throw new ChatError(400, 'reply-not-found')

      return inTurn(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)

        // a retry after a lost answer must not count, fail or send twice
        const earlier = await db.findSent(conversationId, userId, clientId)
        if (earlier) return (await presentAll([earlier], () => member.joinedSeq))[0]!

        await limited(`send:${userId}`, MAX_SENDS_PER_MINUTE, MINUTE)
        if (conversation.directKey) {
          const [a, b] = conversation.directKey.split(':') as [string, string]
          if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
        }
        if (replyToId !== null) {
          const quoted = await db.findMessage(replyToId)
          if (!quoted || quoted.conversationId !== conversationId || quoted.seq <= member.joinedSeq) {
            throw new ChatError(400, 'reply-not-found')
          }
        }
        const message: StoredMessage = {
          id: crypto.randomUUID(),
          conversationId,
          seq: await db.nextSeq(conversationId),
          senderId: userId,
          clientId,
          body,
          replyToId,
          createdAt: new Date(),
          editedAt: null,
          deletedAt: null,
        }
        if (!(await db.insertMessage(message))) throw new Error('Message was not stored')
        await db.setRead(conversationId, userId, message.seq)
        return tellMessage(userId, 'message', message)
      })
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<Message> {
      const text = cleanText(body, MAX_MESSAGE_LENGTH, 'body-required')
      return inTurn(await conversationOfMessage(messageId), async () => {
        const message = await ownMessage(userId, messageId)
        if (message.deletedAt) throw new ChatError(403, 'not-allowed')
        await limited(`send:${userId}`, MAX_SENDS_PER_MINUTE, MINUTE)
        const changed = { ...message, body: text, editedAt: new Date() }
        await db.updateMessage(messageId, changed)
        return tellMessage(userId, 'message-changed', changed)
      })
    },

    /** People delete their own messages. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<Message> {
      return inTurn(await conversationOfMessage(messageId), async () => {
        const message = await ownMessage(userId, messageId)
        const changed = { ...message, body: '', deletedAt: message.deletedAt ?? new Date() }
        await db.updateMessage(messageId, changed)
        return tellMessage(userId, 'message-changed', changed)
      })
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
