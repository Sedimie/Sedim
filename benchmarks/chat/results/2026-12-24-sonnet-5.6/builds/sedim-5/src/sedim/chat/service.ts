// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
import { createLock } from './lock'
import type { ChatDb, ChatEvent, Conversation, Member, Message, MessageView } from './types'

export const MAX_MESSAGE_LENGTH = 4000
export const MAX_TITLE_LENGTH = 100
export const MAX_MEMBERS = 256
export const PAGE_SIZE = 50
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
export const MAX_SHARED_READS = 20

export interface ChatPerson {
  id: string
  name: string
  /** The part of the email address after the @. People only meet others with the same one. */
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
  members: (Pick<Member, 'userId' | 'name' | 'role'> & { lastReadSeq?: number })[]
  lastMessage: MessageView | null
}

const MINUTE = 60_000
// Outsiders get the same answer for a conversation that exists and one that does not.
const notFound = () => new ChatError(404, 'not-found')

function cleanText(value: unknown, max: number, code: string): string {
  // the database may cut text off at a zero character
  const text = typeof value === 'string' ? value.replaceAll('\0', '') : ''
  if (!text.trim()) throw new ChatError(400, code)
  // counted in characters, so an emoji is not two
  if (text.length > max * 2 || [...text].length > max) throw new ChatError(413, 'too-long')
  return text
}

/** `original` is the message this one answers. */
function present(message: Message, original: Message | undefined, joinedSeq: number): MessageView {
  const { clientId: _, replyToId, ...rest } = message
  // a quote must not show what was deleted, or what is from before the reader joined
  const quote = original && !original.deletedAt && original.seq > joinedSeq ? original.body : ''
  return {
    ...rest,
    body: message.deletedAt ? '' : message.body,
    replyTo: replyToId && !message.deletedAt ? { id: replyToId, body: quote } : null,
  }
}

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  // Everything that checks and then writes waits its turn, per conversation. This holds for one
  // server process: message numbers have no gaps, and events leave in the order of the numbers.
  const locked = createLock()

  // two changes in the same millisecond still have an order
  let lastTime = 0
  const now = () => new Date((lastTime = Math.max(Date.now(), lastTime + 1)))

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

  async function views(messages: Message[], joinedSeq: number): Promise<MessageView[]> {
    const ids = [...new Set(messages.flatMap(m => m.replyToId ?? []))]
    const originals = new Map((await db.findMessages(ids)).map(m => [m.id, m]))
    return messages.map(m => present(m, originals.get(m.replyToId ?? ''), joinedSeq))
  }

  /** Sends a message to the members who may see it, each with what they may see of it. */
  async function announce(type: 'message' | 'message-changed', message: Message): Promise<void> {
    const [members, originals] = await Promise.all([
      db.listMembers(message.conversationId),
      db.findMessages(message.replyToId ? [message.replyToId] : []),
    ])
    const original = originals[0]
    // people who joined later must not receive an older message when it is edited
    const allowed = members.filter(m => m.joinedSeq < message.seq)
    const sawOriginal = (m: Member) => !original || m.joinedSeq < original.seq
    for (const saw of [true, false]) {
      const audience = allowed.filter(m => sawOriginal(m) === saw).map(m => m.userId)
      // one view for everyone who saw the original, one for those who did not
      const joinedSeq = saw ? 0 : Number.MAX_SAFE_INTEGER
      if (audience.length > 0) await bus.publish(audience, { type, message: present(message, original, joinedSeq) })
    }
  }

  async function tell(conversationId: string, event: ChatEvent): Promise<void> {
    const members = await db.listMembers(conversationId)
    await bus.publish(members.map(m => m.userId), event)
  }

  async function invited(me: ChatPerson, email: string): Promise<ChatPerson> {
    // also slows down testing which addresses have an account
    await limited(`invite:${me.id}`, 1000, 60 * MINUTE)
    const person = await findUserByEmail(email)
    // other companies and people who blocked you look the same as someone who does not exist
    if (!person || person.id === me.id || !me.domain || person.domain !== me.domain || (await db.isBlocked(me.id, person.id))) {
      throw new ChatError(404, 'user-not-found')
    }
    return person
  }

  async function self(userId: string): Promise<ChatPerson> {
    const me = await findUserById(userId)
    if (!me) throw notFound()
    return me
  }

  const cleanEmail = (email: unknown): string => {
    if (typeof email !== 'string' || !email.trim()) throw new ChatError(400, 'emails-required')
    return email.trim().toLowerCase()
  }

  async function viewConversations(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const [members, messages, unread] = await Promise.all([
      db.listPeers(userId),
      db.listLastMessages(userId),
      db.countUnread(userId),
    ])
    const originals = new Map((await db.findMessages(messages.flatMap(m => m.replyToId ?? []))).map(m => [m.id, m]))
    const membersOf = new Map<string, Member[]>()
    for (const m of members) membersOf.set(m.conversationId, [...(membersOf.get(m.conversationId) ?? []), m])
    const lastOf = new Map(messages.map(m => [m.conversationId, m]))
    const unreadOf = new Map(unread.map(u => [u.conversationId, u.unread]))
    return conversations.map(c => {
      const own = membersOf.get(c.id) ?? []
      const joinedSeq = own.find(m => m.userId === userId)?.joinedSeq ?? 0
      const last = lastOf.get(c.id)
      const shared = own.length <= MAX_SHARED_READS
      return {
        id: c.id,
        title: c.title,
        isDirect: c.directKey !== null,
        lastSeq: c.lastSeq,
        updatedAt: c.updatedAt,
        unread: unreadOf.get(c.id) ?? 0,
        members: own.map(m => ({
          userId: m.userId,
          name: m.name,
          role: m.role,
          ...(shared || m.userId === userId ? { lastReadSeq: m.lastReadSeq } : {}),
        })),
        lastMessage: last && last.seq > joinedSeq ? present(last, originals.get(last.replyToId ?? ''), joinedSeq) : null,
      }
    })
  }

  async function viewOne(userId: string, conversationId: string): Promise<ConversationView> {
    const { conversation } = await memberOf(userId, conversationId)
    // reads more than this one needs, which is simple, and this is not a frequent request
    return (await viewConversations(userId, [conversation]))[0]!
  }

  /** The message of this id, if the user may see it, together with their membership. */
  async function seen(userId: string, messageId: string) {
    const message = await db.findMessage(messageId)
    if (!message) throw notFound()
    const { member } = await memberOf(userId, message.conversationId)
    if (message.seq <= member.joinedSeq) throw notFound()
    return { message, member }
  }

  /** Runs `change` on the user's own message while nothing else touches its conversation. */
  async function changeOwn<T>(userId: string, messageId: string, change: (message: Message, member: Member) => Promise<T>): Promise<T> {
    const { message } = await seen(userId, messageId)
    return locked(message.conversationId, async () => {
      // read again: it may have changed while waiting
      const current = await seen(userId, messageId)
      if (current.message.senderId !== userId) throw new ChatError(403, 'not-allowed')
      return change(current.message, current.member)
    })
  }

  return {
    async listConversations(userId: string): Promise<ConversationView[]> {
      return viewConversations(userId, await db.listConversations(userId))
    },

    getConversation: viewOne,

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(userId: string, input: { emails?: unknown; title?: unknown }): Promise<ConversationView> {
      if (!Array.isArray(input.emails) || input.emails.length === 0) throw new ChatError(400, 'emails-required')
      const emails = [...new Set(input.emails.map(cleanEmail))]
      if (emails.length >= MAX_MEMBERS) throw new ChatError(400, 'too-many-members')
      const isDirect = emails.length === 1 && (input.title === undefined || input.title === null)
      const title = isDirect ? null : cleanText(input.title, MAX_TITLE_LENGTH, 'title-required').trim()
      const me = await self(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(me, email))

      const directKey = isDirect ? [userId, others[0]!.id].sort().join(':') : null
      const conversationId = await locked(directKey ?? userId, async () => {
        const existing = directKey ? await db.findDirect(directKey) : null
        if (existing) return existing.id
        const time = now()
        const id = crypto.randomUUID()
        await db.createConversation(
          { id, title, directKey, lastSeq: 0, createdAt: time, updatedAt: time },
          [me, ...others].map(person => ({
            conversationId: id,
            userId: person.id,
            name: person.name,
            role: person.id === userId && !isDirect ? 'owner' : 'member',
            joinedSeq: 0,
            lastReadSeq: 0,
          })),
        )
        await tell(id, { type: 'conversation', conversationId: id })
        return id
      })
      return viewOne(userId, conversationId)
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      await groupOwnedBy(userId, conversationId)
      const person = await invited(await self(userId), cleanEmail(email))
      await locked(conversationId, async () => {
        const { lastSeq } = await groupOwnedBy(userId, conversationId)
        const members = await db.listMembers(conversationId)
        if (members.some(m => m.userId === person.id)) return
        if (members.length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
        await db.addMembers([
          { conversationId, userId: person.id, name: person.name, role: 'member', joinedSeq: lastSeq, lastReadSeq: lastSeq },
        ])
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    /** Owners remove others. Everyone can leave a group. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      await locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
        if (!(await db.findMember(conversationId, targetId))) throw notFound()
        await db.removeMember(conversationId, targetId)
        const rest = await db.listMembers(conversationId)
        // a group without an owner could never change its members again
        if (rest.length > 0 && !rest.some(m => m.role === 'owner')) await db.setOwner(conversationId, rest[0]!.userId)
        await bus.publish([targetId], { type: 'left', conversationId })
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<MessageView[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      return views(messages.filter(m => m.seq > member.joinedSeq), member.joinedSeq)
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown; replyTo?: unknown }): Promise<MessageView> {
      const body = cleanText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId } = input
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      const replyToId = input.replyTo ?? null
      if (replyToId !== null && typeof replyToId !== 'string') throw new ChatError(400, 'bad-reply')
      await memberOf(userId, conversationId)

      return locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        const view = async (message: Message) => (await views([message], member.joinedSeq))[0]!

        // a retry after a lost answer must not count, fail or send twice
        const earlier = await db.findSent(conversationId, userId, clientId)
        if (earlier) return view(earlier)

        await limited(`send:${userId}`, 60, MINUTE)
        if (conversation.directKey) {
          const [a, b] = conversation.directKey.split(':') as [string, string]
          if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
        }
        if (replyToId !== null) {
          const original = await db.findMessage(replyToId)
          if (!original || original.conversationId !== conversationId || original.seq <= member.joinedSeq) {
            throw new ChatError(400, 'bad-reply')
          }
        }
        const message: Message = {
          id: crypto.randomUUID(),
          conversationId,
          seq: conversation.lastSeq + 1,
          senderId: userId,
          clientId,
          body,
          replyToId,
          createdAt: now(),
          editedAt: null,
          deletedAt: null,
        }
        await db.insertMessage(message)
        await announce('message', message)
        return view(message)
      })
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<MessageView> {
      const text = cleanText(body, MAX_MESSAGE_LENGTH, 'body-required')
      return changeOwn(userId, messageId, async (message, member) => {
        if (message.deletedAt) throw new ChatError(403, 'not-allowed')
        await limited(`send:${userId}`, 60, MINUTE)
        const changed = { ...message, body: text, editedAt: now() }
        await db.updateMessage(messageId, changed)
        await announce('message-changed', changed)
        return (await views([changed], member.joinedSeq))[0]!
      })
    },

    /** The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<MessageView> {
      return changeOwn(userId, messageId, async (message, member) => {
        const changed = { ...message, body: '', deletedAt: message.deletedAt ?? now() }
        if (!message.deletedAt) {
          await db.updateMessage(messageId, changed)
          await announce('message-changed', changed)
        }
        return (await views([changed], member.joinedSeq))[0]!
      })
    },

    async markRead(userId: string, conversationId: string, seq: unknown): Promise<void> {
      if (!Number.isSafeInteger(seq)) throw new ChatError(400, 'seq-required')
      const { member, conversation } = await memberOf(userId, conversationId)
      const upTo = Math.min(seq as number, conversation.lastSeq)
      if (upTo <= member.lastReadSeq) return
      await db.setRead(conversationId, userId, upTo)
      const members = await db.listMembers(conversationId)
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
      const me = await self(userId)
      const target = typeof targetId === 'string' && targetId !== userId ? await findUserById(targetId) : null
      if (!target || target.domain !== me.domain) throw new ChatError(404, 'user-not-found')
      await db.block(userId, target.id)
    },

    unblock: (userId: string, targetId: string) => db.unblock(userId, targetId),
  }
}

export type ChatService = ReturnType<typeof createChatService>
