// src/sedim/chat/service.ts
// The rules of chat: who may read, write and change what. Every function takes the id of the
// signed-in user first and checks it, so the HTTP layer cannot forget to.

import type { Bus } from './bus.js'
import type { FileStore } from './files.js'
import type { ChatDb, ChatEvent, ChatFile, ChatNotice, Conversation, Member, Message, MessageView, Reaction } from './types.js'

export const PAGE_SIZE = 50
const MAX_TITLE_LENGTH = 100
/** In larger groups nobody sees who read what: every reader would cause one event per member. */
const MAX_SHARED_READS = 20
/** Different emoji on one message. */
const MAX_REACTIONS = 20
const EMOJI = /^(?=.*[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3])[\p{Extended_Pictographic}\p{Emoji_Component}]{1,16}$/u
/** Files that were uploaded but never sent are removed after this time. */
const UNSENT_MS = 24 * 60 * 60_000

/** Change them in rules.ts. */
export const defaultLimits = {
  messageLength: 4000,
  /** People in one group, the owner included. */
  members: 256,
  /** Messages sent or edited per person and minute. */
  sendsPerMinute: 60,
  /** People added per person and hour. Also slows down testing which addresses have an account. */
  invitesPerHour: 100,
  /** Size of one attachment. It is held in memory while it is uploaded or read. */
  fileBytes: 10 * 1024 * 1024,
  filesPerMessage: 10,
  uploadsPerHour: 60,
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
  /** May people react to messages with an emoji? Default true. */
  reactions?: boolean
  /**
   * Runs before a message is stored or edited. Return the text to store, or throw a ChatError to refuse it.
   * With attachments the text may be empty.
   */
  beforeSend?(message: { userId: string; conversation: Conversation; body: string; files: ChatFile[] }): string | Promise<string>
  /** Runs once after each new message, for push notifications or emails. `to` is everyone else in the conversation. */
  afterSend?(sent: { message: MessageView; conversation: Conversation; to: string[] }): void | Promise<void>
}

interface SendInput {
  body?: unknown
  clientId?: unknown
  replyTo?: unknown
  files?: unknown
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
  /** Without it there are no attachments. */
  files?: FileStore
  /** New attachments go here instead, such as into the bucket of the module uploads. Older ones are still read from `files`. */
  sharedFiles?: FileStore
  /** Tells people about a message while their chat is closed. */
  notify?(to: string[], notice: ChatNotice, messageId: string): Promise<unknown>
  /** The page of the chat in your app. Notifications open it. */
  page?: string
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

/** Vercel freezes a function once it has answered. This asks it to wait for work that is still going on. */
function keepAlive(work: Promise<unknown>): void {
  type Vercel = { get?(): { waitUntil?(work: Promise<unknown>): void } | undefined }
  const vercel = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as Vercel | undefined
  vercel?.get?.()?.waitUntil?.(work.catch(() => {}))
}

/** The same for every copy of a message, so copies on two servers and tries after a crash find the same files. */
async function idOf(conversationId: string, senderId: string, clientId: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([conversationId, senderId, clientId])))
  return [...new Uint8Array(hash).subarray(0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** What someone who joined at `joinedSeq` may see of a message and of the one it answers. */
function show(
  { replyToId, ...message }: Message,
  answered: Message | undefined,
  joinedSeq: number,
  { files, reactions }: { files: ChatFile[]; reactions: Reaction[] },
): MessageView {
  const emojis = [...new Set(reactions.map(r => r.emoji))]
  const readable = answered && !answered.deletedAt && answered.seq > joinedSeq
  return {
    ...message,
    // a deleted message keeps its number, so others see that something was removed, but not what
    body: message.deletedAt ? '' : message.body,
    replyTo: replyToId ? { id: replyToId, senderId: readable ? answered.senderId : null, body: readable ? answered.body : '' } : null,
    files: message.deletedAt ? [] : files.map(({ id, name, type, size }) => ({ id, name, type, size })),
    reactions: message.deletedAt ? [] : emojis.map(emoji => ({ emoji, userIds: reactions.filter(r => r.emoji === emoji).map(r => r.userId) })),
  }
}

export function createChatService(config: ChatServiceConfig) {
  const { db, bus, limit, rules = {}, files: ownFiles, sharedFiles, ...users } = config
  const store: FileStore | undefined =
    ownFiles && sharedFiles
      ? {
          save: (id, bytes) => sharedFiles.save(id, bytes),
          read: async id => (await ownFiles.read(id)) ?? sharedFiles.read(id),
          remove: async id => void (await Promise.all([sharedFiles.remove(id), ownFiles.remove(id)])),
        }
      : ownFiles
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

  async function extras(messageIds: string[]) {
    if (messageIds.length === 0) return () => ({ files: [], reactions: [] })
    const [files, reactions] = await Promise.all([db.listFiles(messageIds), db.listReactions(messageIds)])
    return (id: string) => ({ files: files.filter(f => f.messageId === id), reactions: reactions.filter(r => r.messageId === id) })
  }

  async function views(messages: Message[], joinedSeq: (message: Message) => number): Promise<MessageView[]> {
    const ids = [...new Set(messages.flatMap(m => m.replyToId ?? []))]
    const answered = new Map(ids.length > 0 ? (await db.findMessages(ids)).map(m => [m.id, m]) : [])
    const of = await extras(messages.map(m => m.id))
    return messages.map(m => show(m, answered.get(m.replyToId ?? ''), joinedSeq(m), of(m.id)))
  }
  const viewOne = async (message: Message, joinedSeq: number) => (await views([message], () => joinedSeq))[0]!

  async function tellMessage(type: 'message' | 'message-changed', message: Message, more: { files: ChatFile[]; reactions: Reaction[] }): Promise<string[]> {
    const answered = message.replyToId ? ((await db.findMessage(message.replyToId)) ?? undefined) : undefined
    // people who joined later must not receive an older message when it is edited, nor an older text in an answer
    const readers = (await db.listMembers([message.conversationId])).filter(m => m.joinedSeq < message.seq)
    const seesAll = (m: Member) => !answered || m.joinedSeq < answered.seq
    for (const group of [readers.filter(seesAll), readers.filter(m => !seesAll(m))]) {
      if (group[0]) await bus.publish(group.map(m => m.userId), { type, message: show(message, answered, group[0].joinedSeq, more) })
    }
    return readers.map(m => m.userId)
  }

  async function mayWrite(userId: string, conversation: Conversation, member: Member, body: string, files: ChatFile[]): Promise<string> {
    if (conversation.announcement && member.role !== 'owner') throw new ChatError(403, 'not-allowed')
    if (!rules.beforeSend) return body
    const text = await rules.beforeSend({ userId, conversation, body, files })
    return files.length > 0 && !text.trim() ? '' : cleanText(text, Infinity, 'body-required')
  }

  /** A message this person may see. */
  async function readable(userId: string, messageId: string) {
    const message = await db.findMessage(messageId)
    if (!message) throw notFound()
    const { member, conversation } = await memberOf(userId, message.conversationId)
    if (message.seq <= member.joinedSeq || message.deletedAt) throw notFound()
    return { message, conversation }
  }

  async function notBlocked({ directKey }: Conversation): Promise<void> {
    if (!directKey) return
    const [a, b] = directKey.split(':') as [string, string]
    if (await db.isBlocked(a, b)) throw new ChatError(403, 'blocked')
  }

  async function removeFiles(files: ChatFile[]): Promise<void> {
    if (files.length === 0) return
    for (const { id } of files) await store?.remove(id)
    await db.removeFiles(files.map(f => f.id))
  }

  /** The uploads named in a new message. They have to be the sender's own, for this conversation, and not sent with another one. */
  async function uploads(userId: string, conversationId: string, messageId: string, ids: unknown): Promise<ChatFile[]> {
    if (ids == null) return []
    if (!Array.isArray(ids) || ids.length > limits.filesPerMessage) throw new ChatError(400, 'too-many-files')
    const files = await Promise.all([...new Set(ids)].map(id => (typeof id === 'string' ? db.findFile(id) : null)))
    return files.map(file => {
      if (file?.uploaderId !== userId || file.conversationId !== conversationId || (file.messageId ?? messageId) !== messageId) throw new ChatError(404, 'file-not-found')
      return file
    })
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

  /** A group without an owner could never change its members again. The one who is in it the longest takes over. */
  async function ensureOwner({ id, directKey }: Conversation, members: Member[]): Promise<void> {
    if (directKey || members.length === 0 || members.some(m => m.role === 'owner')) return
    const next = members.reduce((a, b) => (b.joinedSeq - a.joinedSeq || (b.userId < a.userId ? -1 : 1)) < 0 ? b : a)
    await db.setOwner(id, next.userId)
    next.role = 'owner'
  }

  async function view(userId: string, conversations: Conversation[]): Promise<ConversationView[]> {
    if (conversations.length === 0) return []
    const [members, messages] = await Promise.all([
      db.listMembers(conversations.map(c => c.id)),
      db.listLastMessages(conversations),
    ])
    // the server may have stopped right after the owner left
    for (const c of conversations) await ensureOwner(c, members.filter(m => m.conversationId === c.id))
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
    const { clientId, replyTo } = input
    const wordless = Array.isArray(input.files) && input.files.length > 0 && (input.body == null || (typeof input.body === 'string' && !input.body.trim()))
    const text = wordless ? '' : cleanText(input.body, limits.messageLength, 'body-required')
    if (typeof clientId !== 'string' || !/^[\w-]{1,64}$/.test(clientId)) throw new ChatError(400, 'client-id-required')
    const { conversation, member } = await memberOf(userId, conversationId)

    // a retry after a lost answer must not count, fail or send twice
    const earlier = await db.findSent(conversationId, userId, clientId)
    if (earlier) return viewOne(earlier, member.joinedSeq)

    await limited(`send:${userId}`, limits.sendsPerMinute, MINUTE)
    await notBlocked(conversation)
    const id = await idOf(conversationId, userId, clientId)
    const files = await uploads(userId, conversationId, id, input.files)
    const body = await mayWrite(userId, conversation, member, text, files)
    const answered = typeof replyTo === 'string' ? await db.findMessage(replyTo) : null
    // the same answer for a message of another conversation, from before they joined, or that never was
    if (replyTo != null && (answered?.conversationId !== conversationId || answered.seq <= member.joinedSeq)) {
      throw new ChatError(404, 'reply-not-found')
    }
    const draft = {
      id,
      conversationId,
      senderId: userId,
      clientId,
      body,
      replyToId: answered?.id ?? null,
      createdAt: new Date(),
      editedAt: null,
      deletedAt: null,
    }
    // before the message, so it is never stored without its files, and two messages cannot share one
    if (files.length > 0 && (await db.attachFiles(files.map(f => f.id), draft)) < files.length) {
      await db.detachFiles(id)
      throw new ChatError(404, 'file-not-found')
    }
    // if this fails, the next try has the same id and finds its files
    const seq = await db.addMessage(draft)
    if (seq === null) return viewOne((await db.findSent(conversationId, userId, clientId))!, member.joinedSeq)
    const message: Message = { ...draft, seq }
    const more = { files, reactions: [] }
    const readers = await tellMessage('message', message, more)
    const shown = show(message, answered ?? undefined, member.joinedSeq, more)
    const others = readers.filter(id => id !== userId)
    if (config.notify && others.length > 0) {
      const preview = shown.body || 'Sent a file'
      const text = conversation.title ? { title: conversation.title, body: `${member.name}: ${preview}` } : { title: member.name, body: preview }
      const url = `${config.page ?? '/chat'}?conversation=${encodeURIComponent(conversationId)}`
      const told = config.notify(others, { ...text, url, tag: conversationId, live: true }, id)
      keepAlive(told.catch(err => console.error('[sedim/chat] notify failed:', err)))
    }
    // the message is stored, so a failing notification must not look like a failed send
    const after = (async () => rules.afterSend?.({ message: shown, conversation, to: others }))()
    keepAlive(after.catch(err => console.error('[sedim/chat] afterSend failed:', err)))
    return shown
  }

  async function leave(conversationId: string, userId: string): Promise<void> {
    await db.removeMember(conversationId, userId)
    const [conversation, rest] = await Promise.all([db.findConversation(conversationId), db.listMembers([conversationId])])
    if (conversation) await ensureOwner(conversation, rest)
    await bus.publish([userId], { type: 'left', conversationId })
    await bus.publish(rest.map(m => m.userId), { type: 'conversation', conversationId })
  }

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
          joinedSeq: 0,
          lastReadSeq: 0,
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

    /** Owners remove others. Everyone can leave a group. */
    async removeMember(userId: string, conversationId: string, targetId: string): Promise<void> {
      const { member, conversation } = await memberOf(userId, conversationId)
      if (conversation.directKey || (targetId !== userId && member.role !== 'owner')) throw new ChatError(403, 'not-allowed')
      await leave(conversationId, targetId)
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
      const more = (await extras([messageId]))(messageId)
      const changed = { ...message, body: await mayWrite(userId, conversation, member, text, more.files), editedAt: new Date() }
      await db.updateMessage(messageId, changed)
      // deleted in the meantime
      if ((await db.findMessage(messageId))?.deletedAt !== null) throw new ChatError(403, 'not-allowed')
      await tellMessage('message-changed', changed, more)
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
      await tellMessage('message-changed', changed, { files: [], reactions: [] })
      // last, because the store can be away. Deleting once more tries again
      await removeFiles(await db.listFiles([messageId]))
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

    async react(userId: string, messageId: string, emoji: unknown, on: boolean): Promise<void> {
      if (rules.reactions === false) throw notFound()
      if (typeof emoji !== 'string' || !EMOJI.test(emoji)) throw new ChatError(400, 'emoji-required')
      const { message, conversation } = await readable(userId, messageId)
      await limited(`react:${userId}`, limits.sendsPerMinute, MINUTE)
      const reaction = { messageId, userId, emoji }
      if (on) {
        await notBlocked(conversation)
        const used = new Set((await db.listReactions([messageId])).map(r => r.emoji))
        if (!used.has(emoji) && used.size >= MAX_REACTIONS) throw new ChatError(409, 'too-many-reactions')
        await db.addReaction(reaction)
      } else await db.removeReaction(reaction)
      const readers = (await db.listMembers([conversation.id])).filter(m => m.joinedSeq < message.seq)
      await bus.publish(readers.map(m => m.userId), { type: 'reaction', conversationId: conversation.id, ...reaction, on })
    },

    /** Pass the `next` of an answer as `before` to get older ones. */
    async search(
      userId: string,
      input: { text: unknown; conversationId?: string | undefined; before?: Date | undefined },
    ): Promise<{ messages: MessageView[]; next: Date | null }> {
      const text = cleanText(input.text, 100, 'text-required')
      await limited(`search:${userId}`, 60, MINUTE)
      const { conversationId, before } = input
      const found = await db.searchMessages(userId, text, { conversationId, before, limit: PAGE_SIZE })
      const members = new Map<string, Member | null>()
      for (const { conversationId: id } of found) if (!members.has(id)) members.set(id, await db.findMember(id, userId))
      const joined = (m: Message) => members.get(m.conversationId)?.joinedSeq ?? Infinity
      return {
        messages: await views(found.filter(m => m.seq > joined(m)), joined),
        next: found.length === PAGE_SIZE ? found.at(-1)!.createdAt : null,
      }
    },

    /** Stores a file for a message that is sent next, with its id in `files`. */
    async upload(userId: string, conversationId: string, input: { name: string; type: string; bytes: () => Promise<Uint8Array> }): Promise<MessageView['files'][number]> {
      if (!store) throw notFound()
      const { conversation, member } = await memberOf(userId, conversationId)
      if (conversation.announcement && member.role !== 'owner') throw new ChatError(403, 'not-allowed')
      await notBlocked(conversation)
      await limited(`upload:${userId}`, limits.uploadsPerHour, 60 * MINUTE)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they have no place in a file name
      const cleaned = input.name.replace(/[\u0000-\u001f\u007f/\\]/g, '').trim()
      if (!cleaned) throw new ChatError(400, 'file-name-required')
      const name = [...cleaned].slice(0, 200).join('') // by character, so no emoji is cut in half
      const type = /^[\w.+-]{1,50}\/[\w.+-]{1,100}$/.test(input.type) ? input.type.toLowerCase() : 'application/octet-stream'
      const bytes = await input.bytes()
      if (bytes.byteLength === 0) throw new ChatError(400, 'file-empty')
      await removeFiles(await db.listUploads(userId, new Date(Date.now() - UNSENT_MS)))
      const file = { id: crypto.randomUUID(), conversationId, uploaderId: userId, messageId: null, name, type, size: bytes.byteLength, createdAt: new Date() }
      await db.addFile(file)
      await store.save(file.id, bytes)
      return { id: file.id, name, type, size: file.size }
    },

    async download(userId: string, fileId: string): Promise<{ file: ChatFile; bytes: Uint8Array }> {
      const file = store && (await db.findFile(fileId))
      if (!file) throw notFound()
      if (file.messageId) await readable(userId, file.messageId)
      else if (file.uploaderId !== userId) throw notFound()
      const bytes = await store.read(file.id)
      if (!bytes) throw notFound()
      return { file, bytes }
    },

    /** For deleted accounts: leaves every conversation, empties their messages, and removes their files. */
    async removeUser(userId: string): Promise<void> {
      await removeFiles(await db.listUploads(userId))
      await db.erasePerson(userId)
      for (let page = await db.listConversations(userId, undefined, PAGE_SIZE); page.length > 0; page = await db.listConversations(userId, undefined, PAGE_SIZE)) {
        for (const { id } of page) await leave(id, userId)
      }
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
