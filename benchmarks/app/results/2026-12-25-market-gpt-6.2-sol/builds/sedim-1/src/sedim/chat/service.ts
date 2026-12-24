// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
import type { ChatDb, ChatEvent, Conversation, Member, Message, MessageView } from './types'

export const PAGE_SIZE = 50
const MAX_TITLE_LENGTH = 100
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
const MAX_SHARED_READS = 20

/** Change them in rules.ts. */
export const defaultLimits = {
  messageLength: 4000,
  /** People in one group, the owner included. */
  members: 256,
  /** Messages sent or edited per person and minute. */
  sendsPerMinute: 60,
  /** People added per person and hour. Also slows down testing which addresses have an account. */
  invitesPerHour: 100,
}
export type ChatLimits = typeof defaultLimits

/** Your product's rules. Every one is optional, and chat calls them after its own checks. */
export interface ChatRules {
  limits?: Partial<ChatLimits>
  /** The name others see. Default: the first part of the email. It is stored when someone joins a conversation. */
  nameOf?(person: { id: string; email: string }): string | Promise<string>
  /** May group owners delete messages of others? Default true. */
  ownersDelete?: boolean
  /** May people block each other in one-to-one chats? Default true. */
  blocking?: boolean
  /** May `me` start a chat with `other` or add them to a group? If false, it looks as if they have no account. */
  mayTalk?(me: ChatPerson, other: ChatPerson): boolean | Promise<boolean>
  /** Runs before a message is stored or edited. Return the text to store, or throw a ChatError to refuse it. */
  beforeSend?(message: { userId: string; conversation: Conversation; body: string }): string | Promise<string>
}

interface SendInput {
  body?: unknown
  clientId?: unknown
  replyTo?: unknown
}

export interface ChatPerson {
  id: string
  /** The only part that other people see. */
  name: string
  /** For your rules. Never sent to anyone. */
  email: string
}

export interface ChatServiceConfig {
  db: ChatDb
  bus: Bus
  findUserById(id: string): Promise<ChatPerson | null>
  findUserByEmail(email: string): Promise<ChatPerson | null>
  /** Counts one use and returns false when it is over the limit. */
  limit(key: string, max: number, windowMs: number): Promise<boolean>
  rules?: ChatRules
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
  announcement: boolean
  lastSeq: number
  updatedAt: Date
  unread: number
  members: Pick<Member, 'userId' | 'name' | 'role' | 'lastReadSeq'>[]
  lastMessage: MessageView | null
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

/** What someone who joined at `joinedSeq` may see of a message and of the one it answers. */
function show({ replyToId, ...message }: Message, answered: Message | undefined, joinedSeq: number): MessageView {
  const readable = answered && !answered.deletedAt && answered.seq > joinedSeq
  return {
    ...message,
    // a deleted message keeps its number, so others see that something was removed, but not what
    body: message.deletedAt ? '' : message.body,
    replyTo: replyToId && answered && answered.seq > joinedSeq ? { id: replyToId, senderId: readable ? answered.senderId : null, body: readable ? answered.body : '' } : null,
  }
}

export function createChatService({ db, bus, limit, rules = {}, ...users }: ChatServiceConfig) {
  const named = async (found: ChatPerson | null) =>
    found && rules.nameOf ? { ...found, name: await rules.nameOf({ id: found.id, email: found.email }) } : found
  const findUserById = async (id: string) => named(await users.findUserById(id))
  const findUserByEmail = async (email: string) => named(await users.findUserByEmail(email))
  const limits = { ...defaultLimits, ...rules.limits }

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

  async function views(messages: Message[], joinedSeq: (message: Message) => number): Promise<MessageView[]> {
    const ids = [...new Set(messages.flatMap(m => m.replyToId ?? []))]
    const answered = new Map(ids.length > 0 ? (await db.findMessages(ids)).map(m => [m.id, m]) : [])
    return messages.map(m => show(m, answered.get(m.replyToId ?? ''), joinedSeq(m)))
  }
  const viewOne = async (message: Message, joinedSeq: number) => (await views([message], () => joinedSeq))[0]!

  async function tellMessage(type: 'message' | 'message-changed', message: Message): Promise<void> {
    const answered = message.replyToId ? ((await db.findMessage(message.replyToId)) ?? undefined) : undefined
    // people who joined later must not receive an older message when it is edited, nor an older text in an answer
    const readers = (await db.listMembers([message.conversationId])).filter(m => m.joinedSeq < message.seq)
    const seesAll = (m: Member) => !answered || m.joinedSeq < answered.seq
    for (const group of [readers.filter(seesAll), readers.filter(m => !seesAll(m))]) {
      if (group[0]) await bus.publish(group.map(m => m.userId), { type, message: show(message, answered, group[0].joinedSeq) })
    }
  }

  async function mayWrite(userId: string, conversation: Conversation, member: Member, body: string): Promise<string> {
    if (conversation.announcement && member.role !== 'owner') throw new ChatError(403, 'not-allowed')
    if (!rules.beforeSend) return body
    return cleanText(await rules.beforeSend({ userId, conversation, body }), Infinity, 'body-required')
  }

  async function person(userId: string): Promise<ChatPerson> {
    const found = await findUserById(userId)
    if (!found) throw notFound()
    return found
  }

  async function invited(me: ChatPerson, email: unknown): Promise<ChatPerson> {
    await limited(`invite:${me.id}`, limits.invitesPerHour, 60 * MINUTE)
    const other = typeof email === 'string' ? await findUserByEmail(email.trim().toLowerCase()) : null
    // someone you may not talk to looks the same as someone who does not exist
    if (!other || other.id === me.id || (await db.isBlocked(me.id, other.id)) || (await rules.mayTalk?.(me, other)) === false) {
      throw new ChatError(404, 'user-not-found')
    }
    return other
  }

  async function view(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const [members, messages] = await Promise.all([
      db.listMembers(conversations.map(c => c.id)),
      db.listLastMessages(conversations),
    ])
    const joined = new Map(members.filter(m => m.userId === userId).map(m => [m.conversationId, m.joinedSeq]))
    const shown = await views(messages, m => joined.get(m.conversationId) ?? 0)
    return conversations.map(c => {
      const own = members.filter(m => m.conversationId === c.id)
      const me = own.find(m => m.userId === userId)
      const last = shown.find(m => m.conversationId === c.id)
      return {
        id: c.id,
        title: c.title,
        isDirect: c.directKey !== null,
        announcement: c.announcement,
        lastSeq: c.lastSeq,
        updatedAt: c.updatedAt,
        unread: Math.max(0, c.lastSeq - (me?.lastReadSeq ?? 0)),
        members: own.map(({ userId, name, role, lastReadSeq }) => ({ userId, name, role, lastReadSeq })),
        lastMessage: last && last.seq > (me?.joinedSeq ?? 0) ? last : null,
      }
    })
  }

  async function send(userId: string, conversationId: string, input: SendInput): Promise<MessageView> {
    const text = cleanText(input.body, limits.messageLength, 'body-required')
    const { clientId, replyTo } = input
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
    const { conversation, member } = await memberOf(userId, conversationId)

    // a retry after a lost answer must not count, fail or send twice
    const earlier = await db.findSent(conversationId, userId, clientId)
    if (earlier) return viewOne(earlier, member.joinedSeq)

    await limited(`send:${userId}`, limits.sendsPerMinute, MINUTE)
    if (conversation.directKey) {
      const [a, b] = conversation.directKey.split(':') as [string, string]
      if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
    }
    const body = await mayWrite(userId, conversation, member, text)
    const answered = typeof replyTo === 'string' ? await db.findMessage(replyTo) : null
    // the same answer for a message of another conversation, from before they joined, or that never was
    if (replyTo != null && (answered?.conversationId !== conversationId || answered.seq <= member.joinedSeq)) {
      throw new ChatError(404, 'reply-not-found')
    }
    const message: Message = {
      id: crypto.randomUUID(),
      conversationId,
      seq: await db.nextSeq(conversationId),
      senderId: userId,
      clientId,
      body,
      replyToId: answered?.id ?? null,
      createdAt: new Date(),
      editedAt: null,
      deletedAt: null,
    }
    if (!(await db.insertMessage(message))) return viewOne((await db.findSent(conversationId, userId, clientId))!, member.joinedSeq)
    await db.setRead(conversationId, userId, message.seq)
    await tellMessage('message', message)
    return viewOne(message, member.joinedSeq)
  }

  // shortcut: copies on two servers at the same moment still use up two numbers, needs a transaction to change
  const sending = new Map<string, Promise<MessageView>>()

  return {
    async listConversations(userId: string, before?: Date): Promise<ConversationView[]> {
      return view(userId, await db.listConversations(userId, before, PAGE_SIZE))
    },

    async getConversation(userId: string, conversationId: string): Promise<ConversationView> {
      const { conversation } = await memberOf(userId, conversationId)
      return (await view(userId, [conversation]))[0]!
    },

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(
      userId: string,
      input: { emails?: unknown; title?: unknown; announcement?: unknown },
    ): Promise<ConversationView> {
      const emails = Array.isArray(input.emails) ? [...new Set(input.emails)] : []
      if (emails.length === 0 || emails.length >= limits.members) throw new ChatError(400, 'emails-required')
      const isDirect = emails.length === 1 && input.title == null
      const title = isDirect ? null : cleanText(input.title, MAX_TITLE_LENGTH, 'title-required')
      const me = await person(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(me, email))

      const directKey = isDirect ? [userId, others[0]!.id].sort().join(':') : null
      const now = new Date()
      let conversation = directKey ? await db.findDirect(directKey) : null
      const isNew = !conversation
      if (!conversation) {
        const announcement = !isDirect && input.announcement === true
        const created = { id: crypto.randomUUID(), title, directKey, announcement, lastSeq: 0, createdAt: now, updatedAt: now }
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
          joinedSeq: conversation.lastSeq,
          lastReadSeq: conversation.lastSeq,
        })),
      )
      if (isNew) await tell(conversationId, { type: 'conversation', conversationId })
      return (await view(userId, [conversation]))[0]!
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      const { lastSeq } = await groupOwnedBy(userId, conversationId)
      const other = await invited(await person(userId), email)
      if ((await db.listMembers([conversationId])).length >= limits.members) throw new ChatError(409, 'group-full')
      await db.addMembers([
        { conversationId, userId: other.id, name: other.name, role: 'member', joinedSeq: lastSeq, lastReadSeq: lastSeq },
      ])
      await tell(conversationId, { type: 'conversation', conversationId })
    },

    /** Owners remove others. Everyone can leave their conversation. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      const { member, conversation } = await memberOf(userId, conversationId)
      if (targetId !== userId && (conversation.directKey || member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
      await db.removeMember(conversationId, targetId)
      const rest = await db.listMembers([conversationId])
      // a group without an owner could never change its members again
      if (!conversation.directKey && rest.length > 0 && !rest.some(m => m.role === 'owner')) await db.setOwner(conversationId, rest[0]!.userId)
      await bus.publish([targetId], { type: 'left', conversationId })
      await bus.publish(rest.map(m => m.userId), { type: 'conversation', conversationId })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<MessageView[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      return views(messages.filter(m => m.seq > member.joinedSeq), () => member.joinedSeq)
    },

    /** Copies of a message that arrive together get the same answer. */
    sendMessage(userId: string, conversationId: string, input: SendInput): Promise<MessageView> {
      const key = JSON.stringify([userId, conversationId, input.clientId])
      const running = sending.get(key) ?? send(userId, conversationId, input).finally(() => sending.delete(key))
      sending.set(key, running)
      return running
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<MessageView> {
      const text = cleanText(body, limits.messageLength, 'body-required')
      const message = await db.findMessage(messageId)
      if (!message) throw notFound()
      const { conversation, member } = await memberOf(userId, message.conversationId)
      if (message.senderId !== userId || message.deletedAt) throw new ChatError(403, 'not-allowed')
      await limited(`send:${userId}`, limits.sendsPerMinute, MINUTE)
      const changed = { ...message, body: await mayWrite(userId, conversation, member, text), editedAt: new Date() }
      await db.updateMessage(messageId, changed)
      // deleted in the meantime
      if ((await db.findMessage(messageId))?.deletedAt !== null) throw new ChatError(403, 'not-allowed')
      await tellMessage('message-changed', changed)
      return viewOne(changed, member.joinedSeq)
    },

    /** Senders delete their own messages, and by default group owners delete any. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<MessageView> {
      const message = await db.findMessage(messageId)
      if (!message) throw notFound()
      const { member } = await memberOf(userId, message.conversationId)
      const mayDelete = message.senderId === userId || (member.role === 'owner' && rules.ownersDelete !== false)
      if (!mayDelete) throw new ChatError(403, 'not-allowed')
      const changed = { ...message, body: '', deletedAt: message.deletedAt ?? new Date() }
      await db.updateMessage(messageId, changed)
      await tellMessage('message-changed', changed)
      return viewOne(changed, member.joinedSeq)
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
