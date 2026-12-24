// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus'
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
  /** The part of the email after the @. People can only talk to their own domain. */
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
  lastMessage: MessageView | null
}

/** Empty if the address has none. */
export const emailDomain = (email: string): string => (email.includes('@') ? email.slice(email.lastIndexOf('@') + 1) : '')

const MINUTE = 60_000
// Outsiders get the same answer for a conversation that exists and one that does not.
const notFound = () => new ChatError(404, 'not-found')

/** The text as it was written. Blank text is refused. The zero character, which cuts text short in SQLite, is dropped. */
function checkText(value: unknown, max: number, code: string): string {
  const text = typeof value === 'string' ? value.replaceAll('\0', '') : ''
  if (!text.trim()) throw new ChatError(400, code)
  // counts characters, so an emoji is not two
  if ([...text].length > max) throw new ChatError(413, 'too-long')
  return text
}

/** A message as this viewer may see it. `target` is the message it answers. */
function present(message: Message, target: Message | undefined, joinedSeq: number): MessageView {
  const { clientId: _, replyTo: __, body, ...rest } = message
  return {
    ...rest,
    body: message.deletedAt ? '' : body,
    // the text of a deleted message, or of one from before the viewer joined, is not repeated
    replyTo: target ? { id: target.id, body: target.deletedAt || target.seq <= joinedSeq ? '' : target.body } : null,
  }
}

/** Runs the work for one key one after another. Enough because there is one server process. */
function createLock() {
  const queues = new Map<string, Promise<unknown>>()
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const run = (queues.get(key) ?? Promise.resolve()).then(work)
    const tail: Promise<unknown> = run
      .catch(() => {})
      .then(() => {
        if (queues.get(key) === tail) queues.delete(key)
      })
    queues.set(key, tail)
    return run
  }
}

export function createChatService({ db, bus, findUserById, findUserByEmail, limit }: ChatServiceConfig) {
  // Changes to one conversation happen one at a time, so numbers have no gaps, events arrive in
  // order, and nobody is added or removed halfway through a send.
  const locked = createLock()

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

  async function groupOwnedBy(userId: string, conversationId: string): Promise<Conversation> {
    const { member, conversation } = await memberOf(userId, conversationId)
    if (conversation.directKey || member.role !== 'owner') throw new ChatError(403, 'not-allowed')
    return conversation
  }

  async function limited(key: string, max: number, windowMs: number): Promise<void> {
    if (!(await limit(key, max, windowMs))) throw new ChatError(429, 'rate-limited')
  }

  async function notBlocked(conversation: Conversation): Promise<void> {
    if (!conversation.directKey) return
    const [a, b] = conversation.directKey.split(':') as [string, string]
    if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
  }

  async function replyTargets(messages: Message[]): Promise<Map<string, Message>> {
    const ids = [...new Set(messages.flatMap(m => m.replyTo ?? []))]
    return new Map((ids.length ? await db.findMessages(ids) : []).map(m => [m.id, m]))
  }

  async function presentOne(message: Message, joinedSeq: number): Promise<MessageView> {
    const targets = await replyTargets([message])
    return present(message, targets.get(message.replyTo ?? ''), joinedSeq)
  }

  async function tell(conversationId: string, event: ChatEvent): Promise<void> {
    const members = await db.listMembers(conversationId)
    await bus.publish(members.map(m => m.userId), event)
  }

  async function tellMessage(type: 'message' | 'message-changed', message: Message): Promise<void> {
    const target = (await replyTargets([message])).get(message.replyTo ?? '')
    // people who joined later must not receive an older message when it is changed
    const members = (await db.listMembers(message.conversationId)).filter(m => m.joinedSeq < message.seq)
    // and they get no text from before they joined in an answer to it
    const seesTarget = (m: Member) => !target || m.joinedSeq < target.seq
    for (const group of [members.filter(seesTarget), members.filter(m => !seesTarget(m))]) {
      if (group.length === 0) continue
      await bus.publish(group.map(m => m.userId), { type, message: present(message, target, group[0]!.joinedSeq) })
    }
  }

  async function invited(me: ChatPerson, email: string): Promise<ChatPerson> {
    // also slows down testing which addresses have an account
    await limited(`invite:${me.id}`, 600, 60 * MINUTE)
    const person = me.domain && emailDomain(email) === me.domain ? await findUserByEmail(email) : null
    // another company, or someone who blocked you, looks the same as someone who does not exist
    if (!person || person.id === me.id || person.domain !== me.domain || (await db.isBlocked(me.id, person.id))) {
      throw new ChatError(404, 'user-not-found')
    }
    return person
  }

  const normalize = (email: unknown) => (typeof email === 'string' ? email.trim().toLowerCase() : '')

  async function signedIn(userId: string): Promise<ChatPerson> {
    const me = await findUserById(userId)
    if (!me) throw notFound()
    return me
  }

  /** All of the user's conversations, or only one of them. */
  async function view(userId: string, only?: string): Promise<ConversationView[]> {
    const conversations = await db.listConversations(userId, only)
    if (conversations.length === 0) return []
    const [members, messages, unread] = await Promise.all([
      db.listMembersSharedWith(userId, only),
      db.listLastMessages(userId, only),
      db.countUnread(userId, only),
    ])
    const targets = await replyTargets(messages)
    const membersOf = new Map<string, Member[]>()
    for (const member of members) {
      const list = membersOf.get(member.conversationId)
      if (list) list.push(member)
      else membersOf.set(member.conversationId, [member])
    }
    const lastOf = new Map(messages.map(m => [m.conversationId, m]))
    return conversations.map(c => {
      const own = membersOf.get(c.id) ?? []
      const joinedSeq = own.find(m => m.userId === userId)?.joinedSeq ?? 0
      const last = lastOf.get(c.id)
      return {
        id: c.id,
        title: c.title,
        isDirect: c.directKey !== null,
        lastSeq: c.lastSeq,
        updatedAt: c.updatedAt,
        unread: unread.get(c.id) ?? 0,
        members: own.map(({ userId, name, role, lastReadSeq }) => ({ userId, name, role, lastReadSeq })),
        lastMessage: last && last.seq > joinedSeq ? present(last, targets.get(last.replyTo ?? ''), joinedSeq) : null,
      }
    })
  }

  const oneView = async (userId: string, conversationId: string) => (await view(userId, conversationId))[0]!

  const newMember = (conversationId: string, person: ChatPerson, role: Member['role'], seq: number): Member => ({
    conversationId,
    userId: person.id,
    name: person.name,
    role,
    joinedSeq: seq,
    lastReadSeq: seq,
  })

  return {
    listConversations: (userId: string): Promise<ConversationView[]> => view(userId),

    async getConversation(userId: string, conversationId: string): Promise<ConversationView> {
      await memberOf(userId, conversationId)
      return oneView(userId, conversationId)
    },

    /** One email without a title opens the one-to-one conversation. Anything else makes a group. */
    async startConversation(userId: string, input: { emails?: unknown; title?: unknown }): Promise<ConversationView> {
      const emails = Array.isArray(input.emails) ? [...new Set(input.emails.map(normalize))] : []
      if (emails.length === 0 || emails.length >= MAX_MEMBERS) throw new ChatError(400, 'emails-required')
      const isDirect = emails.length === 1 && (input.title === undefined || input.title === null)
      const title = isDirect ? null : checkText(input.title, MAX_TITLE_LENGTH, 'title-required').trim()
      const me = await signedIn(userId)
      const others: ChatPerson[] = []
      for (const email of emails) others.push(await invited(me, email))

      const directKey = isDirect ? [userId, others[0]!.id].sort().join(':') : null
      // both people may start it at the same moment, and then there is still only one
      return locked(`start:${directKey ?? crypto.randomUUID()}`, async () => {
        const existing = directKey ? await db.findDirect(directKey) : null
        if (existing) return oneView(userId, existing.id)
        const time = now()
        const id = crypto.randomUUID()
        await db.createConversation({ id, title, directKey, lastSeq: 0, createdAt: time, updatedAt: time }, [
          newMember(id, me, isDirect ? 'member' : 'owner', 0),
          ...others.map(person => newMember(id, person, 'member', 0)),
        ])
        await tell(id, { type: 'conversation', conversationId: id })
        return oneView(userId, id)
      })
    },

    async addMember(userId: string, conversationId: string, email: unknown): Promise<void> {
      await groupOwnedBy(userId, conversationId)
      const person = await invited(await signedIn(userId), normalize(email))
      await locked(conversationId, async () => {
        const { lastSeq } = await groupOwnedBy(userId, conversationId)
        const members = await db.listMembers(conversationId)
        if (members.some(m => m.userId === person.id)) return
        if (members.length >= MAX_MEMBERS) throw new ChatError(409, 'group-full')
        await db.addMember(newMember(conversationId, person, 'member', lastSeq))
        await tell(conversationId, { type: 'conversation', conversationId })
      })
    },

    /** Owners remove others. Everyone can leave a group. */
    removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      return locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)
        if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
        if (!(await db.findMember(conversationId, targetId))) throw notFound()
        await db.removeMember(conversationId, targetId)
        const rest = await db.listMembers(conversationId)
        // a group without an owner could never change its members again
        if (rest.length > 0 && !rest.some(m => m.role === 'owner')) await db.setOwner(conversationId, rest[0]!.userId)
        await bus.publish([targetId], { type: 'left', conversationId })
        await bus.publish(rest.map(m => m.userId), { type: 'conversation', conversationId })
      })
    },

    async listMessages(userId: string, conversationId: string, range: { after?: number | undefined; before?: number | undefined }): Promise<MessageView[]> {
      const { member } = await memberOf(userId, conversationId)
      const messages = await db.listMessages(conversationId, {
        after: range.after === undefined ? undefined : Math.max(range.after, member.joinedSeq),
        before: range.before,
        limit: PAGE_SIZE,
      })
      const targets = await replyTargets(messages)
      return messages.filter(m => m.seq > member.joinedSeq).map(m => present(m, targets.get(m.replyTo ?? ''), member.joinedSeq))
    },

    async sendMessage(userId: string, conversationId: string, input: { body?: unknown; clientId?: unknown; replyTo?: unknown }): Promise<MessageView> {
      const body = checkText(input.body, MAX_MESSAGE_LENGTH, 'body-required')
      const { clientId, replyTo = null } = input
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
      if (replyTo !== null && typeof replyTo !== 'string') throw new ChatError(400, 'bad-reply')

      return locked(conversationId, async () => {
        const { member, conversation } = await memberOf(userId, conversationId)

        // a retry after a lost answer must not count, fail or send twice
        const earlier = await db.findSent(conversationId, userId, clientId)
        if (earlier) return presentOne(earlier, member.joinedSeq)

        if (replyTo !== null) {
          const target = await db.findMessage(replyTo)
          if (!target || target.conversationId !== conversationId || target.seq <= member.joinedSeq) throw new ChatError(400, 'bad-reply')
        }
        await limited(`send:${userId}`, 120, MINUTE)
        await notBlocked(conversation)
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
        return presentOne(message, member.joinedSeq)
      })
    },

    async editMessage(userId: string, messageId: string, body: unknown): Promise<MessageView> {
      const text = checkText(body, MAX_MESSAGE_LENGTH, 'body-required')
      const found = await db.findMessage(messageId)
      if (!found) throw notFound()
      return locked(found.conversationId, async () => {
        const { member, conversation } = await memberOf(userId, found.conversationId)
        const message = (await db.findMessage(messageId))!
        // from before they joined (again): they cannot see it, so they cannot rewrite it
        const hidden = message.seq <= member.joinedSeq
        if (message.senderId !== userId) throw hidden ? notFound() : new ChatError(403, 'not-allowed')
        if (hidden || message.deletedAt) throw new ChatError(403, 'not-allowed')
        await limited(`send:${userId}`, 120, MINUTE)
        await notBlocked(conversation)
        const changed = { ...message, body: text, editedAt: now() }
        await db.updateMessage(messageId, changed)
        await tellMessage('message-changed', changed)
        return presentOne(changed, member.joinedSeq)
      })
    },

    /** People delete their own messages. The text is really removed. */
    async deleteMessage(userId: string, messageId: string): Promise<MessageView> {
      const found = await db.findMessage(messageId)
      if (!found) throw notFound()
      return locked(found.conversationId, async () => {
        const { member } = await memberOf(userId, found.conversationId)
        const message = (await db.findMessage(messageId))!
        if (message.senderId !== userId) throw message.seq <= member.joinedSeq ? notFound() : new ChatError(403, 'not-allowed')
        if (message.deletedAt) return presentOne(message, member.joinedSeq)
        const changed = { ...message, body: '', deletedAt: now() }
        await db.updateMessage(messageId, changed)
        await tellMessage('message-changed', changed)
        return presentOne(changed, member.joinedSeq)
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
      if (typeof targetId !== 'string' || targetId === userId) throw new ChatError(404, 'user-not-found')
      const [me, target] = await Promise.all([signedIn(userId), findUserById(targetId)])
      if (!target || target.domain !== me.domain) throw new ChatError(404, 'user-not-found')
      await db.block(userId, targetId)
    },

    unblock: (userId: string, targetId: string) => db.unblock(userId, targetId),
  }
}

export type ChatService = ReturnType<typeof createChatService>
