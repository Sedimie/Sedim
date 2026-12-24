// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
import type { ChatDb, ChatEvent, Conversation, ConversationView, Member, Message, MessageView } from './types'

export const MAX_MESSAGE_LENGTH = 4000
export const MAX_TITLE_LENGTH = 100
export const MAX_MEMBERS = 256
export const PAGE_SIZE = 50
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
export const MAX_SHARED_READS = 20

export interface ChatPerson {
  id: string
  email: string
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

const MINUTE = 60_000
// Outsiders get the same answer for a conversation that exists and one that does not.
const notFound = () => new ChatError(404, 'not-found')

/** The company of an email address. Null if it has none, and then it matches nobody. */
function domainOf(email: string): string | null {
  const at = email.lastIndexOf('@')
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : null
}

/** Keeps the text as typed. Counts characters, so an emoji is not two. */
function cleanText(value: unknown, max: number, code: string): string {
  // no zero characters, and no half emoji, which the database would store differently
  const text = typeof value === 'string' ? Buffer.from(value.replaceAll('\0', '')).toString() : ''
  if (!text.trim()) throw new ChatError(400, code)
  if ([...text].length > max) throw new ChatError(413, 'too-long')
  return text
}

/** `quoted` is the message it answers. Its text is left out for members who joined after it. */
function show(message: Message, quoted: Message | undefined, joinedSeq: number): MessageView {
  const { clientId: _, replyTo, ...rest } = message
  const readable = quoted && !quoted.deletedAt && quoted.seq > joinedSeq
  return { ...rest, replyTo: replyTo === null ? null : { id: replyTo, body: readable ? quoted.body : '' } }
}

/**
 * Runs the changes to one conversation one after another, so a check still holds when its change
 * is made, and events go out in order. Enough for one server process, which is what we run.
 */
function createLock() {
  const tails = new Map<string, Promise<unknown>>()
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const result = (tails.get(key) ?? Promise.resolve()).then(work)
    const tail = result.catch(() => {})
    tails.set(key, tail)
    try {
      return await result
    } finally {
      if (tails.get(key) === tail) tails.delete(key)
    }
  }
}

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  const locked = createLock()

  // two changes in the same millisecond must still have an order in the conversation list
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

  async function views(messages: Message[], joinedSeqOf: (m: Message) => number): Promise<MessageView[]> {
    const quoted = await db.findMessages([...new Set(messages.flatMap(m => m.replyTo ?? []))])
    const byId = new Map(quoted.map(m => [m.id, m]))
    return messages.map(m => show(m, byId.get(m.replyTo ?? ''), joinedSeqOf(m)))
  }

  const viewOne = async (message: Message, joinedSeq: number) => (await views([message], () => joinedSeq))[0]!

  async function tell(conversationId: string, event: ChatEvent): Promise<void> {
    const members = await db.listMembers([conversationId])
    await bus.publish(members.map(m => m.userId), event)
  }

  /** Sends a new or changed message to every member who may see it. */
  async function tellMessage(type: 'message' | 'message-changed', message: Message): Promise<void> {
    // people who joined later must not receive an older message when it is edited
    const members = (await db.listMembers([message.conversationId])).filter(m => m.joinedSeq < message.seq)
    const quoted = message.replyTo ? ((await db.findMessage(message.replyTo)) ?? undefined) : undefined
    // some may have joined after the quoted message, and they get it without that text
    const seesQuote = (m: Member) => !quoted || m.joinedSeq < quoted.seq
    for (const group of [members.filter(seesQuote), members.filter(m => !seesQuote(m))]) {
      if (group.length === 0) continue
      await bus.publish(group.map(m => m.userId), { type, message: show(message, quoted, group[0]!.joinedSeq) })
    }
  }

  async function myself(userId: string): Promise<ChatPerson> {
    const me = await findUserById(userId)
    if (!me) throw notFound()
    return me
  }

  /** The person with this address, if they work at the same company as `me`. */
  async function colleague(me: ChatPerson, email: string): Promise<ChatPerson> {
    // also slows down testing which addresses have an account
    await limited(`invite:${me.id}`, 1000, 60 * MINUTE)
    const domain = domainOf(me.email)
    // another company looks the same as someone who does not exist
    const person = domain !== null && domainOf(email) === domain ? await findUserByEmail(email) : null
    if (!person || person.id === me.id || domainOf(person.email) !== domain) throw new ChatError(404, 'user-not-found')
    return person
  }

  async function notBlocked(userId: string, otherId: string): Promise<void> {
    // someone who blocked you looks the same as someone who does not exist
    if (await db.isBlocked(userId, otherId)) throw new ChatError(404, 'user-not-found')
  }

  async function describe(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const [members, last, counts] = await Promise.all([
      db.listMembers(conversations.map(c => c.id)),
      db.listLastMessages(userId),
      db.countUnread(userId),
    ])
    const joined = new Map(members.filter(m => m.userId === userId).map(m => [m.conversationId, m.joinedSeq]))
    const shown = await views(last.filter(m => joined.has(m.conversationId)), m => joined.get(m.conversationId)!)
    const lastOf = new Map(shown.map(m => [m.conversationId, m]))
    const unreadOf = new Map(counts.map(c => [c.conversationId, c.unread]))
    const membersOf = new Map<string, { userId: string }[]>(conversations.map(c => [c.id, []]))
    for (const m of members) membersOf.get(m.conversationId)?.push({ userId: m.userId })
    return conversations.map(c => ({
      id: c.id,
      title: c.title,
      members: membersOf.get(c.id)!,
      unread: unreadOf.get(c.id) ?? 0,
      lastMessage: lastOf.get(c.id) ?? null,
    }))
  }

  const newMember = (conversationId: string, userId: string, role: Member['role'], joinedSeq: number): Member => ({
    conversationId,
    userId,
    role,
    joinedSeq,
    lastReadSeq: joinedSeq,
  })

  /** The first user started it, and owns it if it is a group. */
  async function create(title: string | null, directKey: string | null, userIds: string[]): Promise<Conversation> {
    const at = now()
    const conversation: Conversation = { id: crypto.randomUUID(), title, directKey, lastSeq: 0, createdAt: at, updatedAt: at }
    const members = userIds.map((id, i) => newMember(conversation.id, id, i === 0 && !directKey ? 'owner' : 'member', 0))
    await db.createConversation(conversation, members)
    await tell(conversation.id, { type: 'conversation', conversationId: conversation.id })
    return conversation
  }

  /** Edits and deletions: only of your own message, and only one you can still see. */
  async function changeOwn(userId: string, messageId: string, change: (message: Message) => Promise<Message>): Promise<MessageView> {
    const found = await db.findMessage(messageId)
    if (!found) throw notFound()
    return locked(found.conversationId, async () => {
      const { member } = await memberOf(userId, found.conversationId)
      // read again: it may have changed while this waited its turn
      const message = await db.findMessage(messageId)
      if (!message || message.seq <= member.joinedSeq) throw notFound()
      if (message.senderId !== userId) throw new ChatError(403, 'not-allowed')
      const changed = await change(message)
      await db.updateMessage(messageId, changed)
      await tellMessage('message-changed', changed)
      return viewOne(changed, member.joinedSeq)
    })
  }

  return {
    async listConversations(userId: string): Promise<ConversationView[]> {
      return describe(userId, await db.listConversations(userId))
    },

    async getConversation(userId: string, conversationId: string): Promise<ConversationView> {
      const { conversation } = await memberOf(userId, conversationId)
      return (await describe(userId, [conversation]))[0]!
    },

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(userId: string, input: { emails?: unknown; title?: unknown }): Promise<ConversationView> {
      const list: unknown[] | null = Array.isArray(input.emails) ? input.emails : null
      if (!list || !list.every((e): e is string => typeof e === 'string')) throw new ChatError(400, 'emails-required')
      const emails = [...new Set(list.map(e => e.trim().toLowerCase()))]
      if (emails.length >= MAX_MEMBERS) throw new ChatError(400, 'too-many-members')
      const isDirect = emails.length === 1 && (input.title === undefined || input.title === null)
      const title = isDirect ? null : cleanText(input.title, MAX_TITLE_LENGTH, 'title-required').trim()
      const me = await myself(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await colleague(me, email))

      let conversation: Conversation
      if (isDirect) {
        const otherId = others[0]!.id
        const directKey = [userId, otherId].sort().join(':')
        conversation = await locked(directKey, async () => {
          const existing = await db.findDirect(directKey)
          if (existing) return existing
          await notBlocked(userId, otherId)
          return create(null, directKey, [userId, otherId])
        })
      } else {
        for (const other of others) await notBlocked(userId, other.id)
        conversation = await create(title, null, [userId, ...others.map(o => o.id)])
      }
      return (await describe(userId, [conversation]))[0]!
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      // checked first, so only owners can use this to look for accounts
      await groupOwnedBy(userId, conversationId)
      if (typeof email !== 'string') throw new ChatError(400, 'email-required')
      const person = await colleague(await myself(userId), email.trim().toLowerCase())
      await notBlocked(userId, person.id)
      await locked(conversationId, async () => {
        const { lastSeq } = await groupOwnedBy(userId, conversationId)
        const members = await db.listMembers([conversationId])
        if (members.some(m => m.userId === person.id)) return
        if (members.length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
        await db.addMember(newMember(conversationId, person.id, 'member', lastSeq))
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    /** Owners remove others. Everyone can leave a group. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      await locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
        const members = await db.listMembers([conversationId])
        if (!members.some(m => m.userId === targetId)) throw notFound()
        const rest = members.filter(m => m.userId !== targetId)
        // a group without an owner could never change its members again: the longest member takes over
        const newOwnerId = rest.some(m => m.role === 'owner') ? undefined : rest[0]?.userId
        await db.removeMember(conversationId, targetId, newOwnerId)
        await bus.publish([targetId], { type: 'left', conversationId })
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<MessageView[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, member.joinedSeq, { ...range, limit: PAGE_SIZE })
      return views(messages, () => member.joinedSeq)
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown; replyTo?: unknown }): Promise<MessageView> {
      const body = cleanText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId } = input
      const replyTo = input.replyTo ?? null
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      if (replyTo !== null && typeof replyTo !== 'string') throw new ChatError(400, 'bad-request')

      return locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)

        // a retry after a lost answer must not count, fail or send twice
        const earlier = await db.findSent(conversationId, userId, clientId)
        if (earlier) return viewOne(earlier, member.joinedSeq)

        await limited(`send:${userId}`, 300, MINUTE)
        if (conversation.directKey) {
          const [a, b] = conversation.directKey.split(':') as [string, string]
          if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
        }
        if (replyTo !== null) {
          const quoted = await db.findMessage(replyTo)
          if (!quoted || quoted.conversationId !== conversationId || quoted.seq <= member.joinedSeq) throw new ChatError(404, 'reply-not-found')
        }
        const message: Message = {
          id: crypto.randomUUID(),
          conversationId,
          seq: conversation.lastSeq + 1,
          senderId: userId,
          clientId,
          body,
          replyTo,
          createdAt: now(),
          editedAt: null,
          deletedAt: null,
        }
        await db.addMessage(message)
        await tellMessage('message', message)
        return viewOne(message, member.joinedSeq)
      })
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<MessageView> {
      const text = cleanText(body, MAX_MESSAGE_LENGTH, 'body-required')
      return changeOwn(userId, messageId, async message => {
        if (message.deletedAt) throw new ChatError(403, 'not-allowed')
        await limited(`edit:${userId}`, 300, MINUTE)
        return { ...message, body: text, editedAt: now() }
      })
    },

    /** People delete their own messages. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<MessageView> {
      return changeOwn(userId, messageId, async message => ({ ...message, body: '', deletedAt: message.deletedAt ?? now() }))
    },

    async markRead(userId: string, conversationId: string, seq: unknown): Promise<void> {
      if (!Number.isSafeInteger(seq) || (seq as number) < 0) throw new ChatError(400, 'seq-required')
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
