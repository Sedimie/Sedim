// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
import type { ChatDb, ChatEvent, Conversation, Member, Message, StoredMessage } from './types'

export const MAX_MESSAGE_LENGTH = 4000
export const MAX_TITLE_LENGTH = 100
export const MAX_MEMBERS = 256
export const PAGE_SIZE = 50
/** Messages sent or edited per user and minute. */
export const MAX_SENDS_PER_MINUTE = 120
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
export const MAX_SHARED_READS = 20

export interface ChatPerson {
  id: string
  name: string
  /** The part of their email after the @. People only reach others with the same one. */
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

function cleanText(value: unknown, max: number, code: string): string {
  // SQLite cuts text off at the zero character
  const text = typeof value === 'string' ? value.replaceAll('\0', '') : ''
  if (!text.trim()) throw new ChatError(400, code)
  // counted as characters, so an emoji is one and not two
  if (text.length > max && [...text].length > max) throw new ChatError(413, 'too-long')
  return text
}

/** What a member who joined at `joinedSeq` gets to see of a message and of the one it answers. */
function present(message: StoredMessage, original: StoredMessage | undefined, joinedSeq: number): Message {
  const { clientId: _, replyToId, ...rest } = message
  // a quote must not show deleted text, or text from before the reader joined
  const readable = original && !original.deletedAt && original.seq > joinedSeq
  return {
    ...rest,
    body: message.deletedAt ? '' : message.body,
    replyTo: replyToId ? { id: replyToId, body: readable ? original.body : '' } : null,
  }
}

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  // One change at a time per conversation, so that nothing happens between a check and its write,
  // and events leave in the order of the changes. This relies on there being one server process.
  const queues = new Map<string, Promise<unknown>>()
  function locked<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (queues.get(key) ?? Promise.resolve()).then(work)
    const tail: Promise<unknown> = result
      .catch(() => {})
      .then(() => {
        if (queues.get(key) === tail) queues.delete(key)
      })
    queues.set(key, tail)
    return result
  }

  // never the same twice, so "latest activity first" has one answer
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

  async function limited(key: string, max: number, windowMs: number): Promise<void> {
    if (!(await limit(key, max, windowMs))) throw new ChatError(429, 'rate-limited')
  }

  async function tell(conversationId: string, event: ChatEvent): Promise<void> {
    const members = await db.listMembers([conversationId])
    await bus.publish(members.map(m => m.userId), event)
  }

  async function originalsOf(messages: StoredMessage[]): Promise<Map<string, StoredMessage>> {
    const ids = [...new Set(messages.flatMap(m => m.replyToId ?? []))]
    return new Map((await db.findMessages(ids)).map(m => [m.id, m]))
  }

  async function show(message: StoredMessage, joinedSeq: number): Promise<Message> {
    return present(message, (await originalsOf([message])).get(message.replyToId ?? ''), joinedSeq)
  }

  /** Sends a message to everyone who may see it, each in the form they may see it. */
  async function announce(type: 'message' | 'message-changed', message: StoredMessage): Promise<void> {
    const original = (await originalsOf([message])).get(message.replyToId ?? '')
    for (const member of await db.listMembers([message.conversationId])) {
      // people who joined later must not receive an older message when it is edited
      if (member.joinedSeq >= message.seq) continue
      await bus.publish([member.userId], { type, message: present(message, original, member.joinedSeq) })
    }
  }

  async function self(userId: string): Promise<ChatPerson> {
    const me = await findUserById(userId)
    if (!me) throw notFound()
    return me
  }

  /** A person the user may talk to: another one from the same company. */
  async function invited(me: ChatPerson, email: unknown): Promise<ChatPerson> {
    if (typeof email !== 'string') throw new ChatError(400, 'email-required')
    const address = email.trim().toLowerCase()
    // decided from the text alone, so it tells nothing about who has an account elsewhere
    if (!me.domain || address.slice(address.lastIndexOf('@') + 1) !== me.domain) throw new ChatError(403, 'other-domain')
    // also slows down testing which addresses have an account. Must allow a group of MAX_MEMBERS.
    await limited(`invite:${me.id}`, 4 * MAX_MEMBERS, 60 * MINUTE)
    const person = await findUserByEmail(address)
    // someone who blocked you looks the same as someone who does not exist
    if (!person || person.domain !== me.domain || person.id === me.id || (await db.isBlocked(me.id, person.id))) {
      throw new ChatError(404, 'user-not-found')
    }
    return person
  }

  async function view(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const ids = conversations.map(c => c.id)
    const [members, messages] = await Promise.all([db.listMembers(ids), db.listLastMessages(ids)])
    const originals = await originalsOf(messages)
    const membersOf = new Map<string, Member[]>(ids.map(id => [id, []]))
    for (const member of members) membersOf.get(member.conversationId)!.push(member)
    const lastOf = new Map(messages.map(m => [m.conversationId, m]))
    return conversations.flatMap(c => {
      const own = membersOf.get(c.id)!
      const me = own.find(m => m.userId === userId)
      // removed while this was loading
      if (!me) return []
      const last = lastOf.get(c.id)
      return {
        id: c.id,
        title: c.title,
        isDirect: c.directKey !== null,
        lastSeq: c.lastSeq,
        updatedAt: c.updatedAt,
        unread: Math.max(0, c.lastSeq - me.lastReadSeq),
        members: own.map(({ userId, name, role, lastReadSeq }) => ({ userId, name, role, lastReadSeq })),
        lastMessage: last && last.seq > me.joinedSeq ? present(last, originals.get(last.replyToId ?? ''), me.joinedSeq) : null,
      }
    })
  }

  /** Finds the user's own message, then runs `work` while nothing else changes it. */
  async function onOwnMessage<T>(userId: string, messageId: string, work: (message: StoredMessage, member: Member) => Promise<T>) {
    const found = await db.findMessage(messageId)
    if (!found) throw notFound()
    return locked(found.conversationId, async () => {
      const { member } = await memberOf(userId, found.conversationId)
      const message = await db.findMessage(messageId)
      // also their own, if it is from before they were added again
      if (!message || message.seq <= member.joinedSeq) throw notFound()
      if (message.senderId !== userId) throw new ChatError(403, 'not-allowed')
      return work(message, member)
    })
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
      const me = await self(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(me, email))

      const directKey = isDirect ? [userId, others[0]!.id].sort().join(':') : null
      const conversation = await locked(directKey ?? crypto.randomUUID(), async () => {
        const existing = directKey ? await db.findDirect(directKey) : null
        if (existing) return existing
        const time = now()
        const created = { id: crypto.randomUUID(), title, directKey, lastSeq: 0, createdAt: time, updatedAt: time }
        await db.createConversation(
          created,
          [me, ...others].map(({ id, name }) => ({
            conversationId: created.id,
            userId: id,
            name,
            role: id === userId && !isDirect ? ('owner' as const) : ('member' as const),
            joinedSeq: 0,
            lastReadSeq: 0,
          })),
        )
        await tell(created.id, { type: 'conversation', conversationId: created.id })
        return created
      })
      return (await view(userId, [conversation]))[0]!
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      await locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || member.role !== 'owner') throw new ChatError(403, 'not-allowed')
        const person = await invited(await self(userId), email)
        const members = await db.listMembers([conversationId])
        if (members.some(m => m.userId === person.id)) return
        if (members.length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
        const { lastSeq } = conversation
        await db.addMember({ conversationId, userId: person.id, name: person.name, role: 'member', joinedSeq: lastSeq, lastReadSeq: lastSeq })
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    /** Owners remove others. Everyone can leave a group. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      await locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
        if (!(await db.findMember(conversationId, targetId))) throw new ChatError(404, 'user-not-found')
        await db.removeMember(conversationId, targetId)
        await bus.publish([targetId], { type: 'left', conversationId })
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<Message[]> {
      const { member } = await memberOf(userId, conversationId)
      const stored = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      const visible = stored.filter(m => m.seq > member.joinedSeq)
      const originals = await originalsOf(visible)
      return visible.map(m => present(m, originals.get(m.replyToId ?? ''), member.joinedSeq))
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown; replyTo?: unknown }): Promise<Message> {
      const body = cleanText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId } = input
      const replyToId = input.replyTo ?? null
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      if (replyToId !== null && typeof replyToId !== 'string') throw new ChatError(400, 'bad-reply')

      return locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)

        // a retry after a lost answer must not count, fail or send twice
        const earlier = await db.findSent(conversationId, userId, clientId)
        if (earlier) return show(earlier, member.joinedSeq)

        await limited(`send:${userId}`, MAX_SENDS_PER_MINUTE, MINUTE)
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
        const message: StoredMessage = {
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
        await db.appendMessage(message)
        await announce('message', message)
        return show(message, member.joinedSeq)
      })
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<Message> {
      const text = cleanText(body, MAX_MESSAGE_LENGTH, 'body-required')
      return onOwnMessage(userId, messageId, async (message, member) => {
        if (message.deletedAt) throw new ChatError(403, 'not-allowed')
        await limited(`send:${userId}`, MAX_SENDS_PER_MINUTE, MINUTE)
        const changed = { ...message, body: text, editedAt: new Date() }
        await db.updateMessage(messageId, changed)
        await announce('message-changed', changed)
        return show(changed, member.joinedSeq)
      })
    },

    /** People delete their own messages. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<Message> {
      return onOwnMessage(userId, messageId, async (message, member) => {
        if (message.deletedAt) return show(message, member.joinedSeq)
        const changed = { ...message, body: '', deletedAt: new Date() }
        await db.updateMessage(messageId, changed)
        await announce('message-changed', changed)
        return show(changed, member.joinedSeq)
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
      const target = typeof targetId === 'string' && targetId !== userId ? await findUserById(targetId) : null
      if (!target || target.domain !== (await self(userId)).domain) throw new ChatError(404, 'user-not-found')
      await db.block(userId, target.id)
    },

    unblock: (userId: string, targetId: string) => db.unblock(userId, targetId),
  }
}

export type ChatService = ReturnType<typeof createChatService>
