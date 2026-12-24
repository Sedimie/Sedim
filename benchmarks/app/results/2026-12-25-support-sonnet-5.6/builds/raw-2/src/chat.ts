import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { isTeamEmail } from './config'
import { db, exclusive } from './db'
import { conversations, members, messages, users } from './db/schema'
import { openStream, send } from './events'
import { body, fail, length, normalizeEmail } from './http'
import { redactCards } from './redact'
import { requireSession } from './session'

export const chat = Router()

type User = typeof users.$inferSelect
type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect

/** Every route runs alone, as the logged-in user. */
function route(handler: (user: User, req: Request) => Promise<object>) {
  return async (req: Request, res: import('express').Response) => {
    res.json(await exclusive(async () => handler((await requireSession(req)).user, req)))
  }
}

chat.use(async (req, _res, next) => {
  await requireSession(req)
  next()
})

let clock = 0
/** The time in ms, never twice the same, so that "latest first" has no ties. */
const tick = () => (clock = Math.max(Date.now(), clock + 1))

const param = (req: Request, name: string) => String(req.params[name])

/** The conversation and the user's membership, or 404 for everyone else. */
async function membership(conversationId: string, userId: string) {
  const row = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
    .get()
  return row ?? fail(404, 'No such conversation')
}

/**
 * Messages as one member sees them: the text of a quoted message from before
 * they joined is left out.
 */
async function present(rows: Message[], joinedSeq: number) {
  const ids = rows.flatMap((m) => (m.replyToId && !m.deletedAt ? [m.replyToId] : []))
  const quoted = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)) : []
  return rows.map((m) => {
    const target = quoted.find((q) => q.id === m.replyToId)
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      senderId: m.senderId,
      body: m.body,
      replyTo: target ? { id: target.id, body: target.seq > joinedSeq ? target.body : '' } : null,
      clientId: m.clientId,
      createdAt: m.createdAt,
      editedAt: m.editedAt,
      deletedAt: m.deletedAt,
    }
  })
}

async function presentOne(message: Message, joinedSeq: number) {
  return (await present([message], joinedSeq))[0]!
}

/** Sends a message event to every member who can see the message. */
async function publish(type: 'message' | 'message-changed', message: Message) {
  const audience = await db.select().from(members).where(eq(members.conversationId, message.conversationId))
  for (const member of audience) {
    if (message.seq > member.joinedSeq) {
      send(member.userId, { type, message: await presentOne(message, member.joinedSeq) })
    }
  }
}

async function view(conversation: Conversation, member: Member) {
  const people = await db
    .select({ userId: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id))
    .orderBy(asc(members.joinedAt))
  const inConversation = eq(messages.conversationId, conversation.id)
  const unread = await db
    .select({ n: count() })
    .from(messages)
    .where(and(inConversation, gt(messages.seq, Math.max(member.readSeq, member.joinedSeq)),
      ne(messages.senderId, member.userId), isNull(messages.deletedAt)))
    .get()
  const last = await db
    .select()
    .from(messages)
    .where(and(inConversation, gt(messages.seq, member.joinedSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)
    .get()
  return {
    id: conversation.id,
    title: conversation.title,
    members: people,
    unread: unread?.n ?? 0,
    lastMessage: last ? await presentOne(last, member.joinedSeq) : null,
    isGroup: conversation.directKey === null,
    ownerId: conversation.ownerId,
  }
}

async function viewFor(conversationId: string, userId: string) {
  const { conversation, member } = await membership(conversationId, userId)
  return { conversation: await view(conversation, member) }
}

/** Looks people up by email, after checking that `user` may talk to them. */
async function invitees(user: User, emails: string[]): Promise<User[]> {
  // Checked first, so a guest cannot find out which other guests have accounts.
  if (!isTeamEmail(user.email) && !emails.every(isTeamEmail)) fail(403, 'Guests can only add team members')
  const found = await db.select().from(users).where(inArray(users.email, emails))
  if (found.length !== emails.length) fail(404, 'No account with that email')
  return found
}

const newMember = (conversationId: string, userId: string, seq: number) =>
  ({ conversationId, userId, joinedSeq: seq, readSeq: seq, joinedAt: tick() })

// --- Conversations ---

chat.post('/conversations', route(async (user, req) => {
  const input = body(req)
  const list = input['emails']
  if (!Array.isArray(list) || list.length === 0 || list.length > 100) fail(400, 'emails must list 1 to 100 people')
  const normalized = (list as unknown[]).map((e) => normalizeEmail(e) ?? fail(400, 'Bad email'))
  const emails = [...new Set(normalized)].filter((e) => e !== user.email)
  if (emails.length === 0) fail(400, 'Add someone other than yourself')

  const rawTitle = input['title'] ?? ''
  if (typeof rawTitle !== 'string' || length(rawTitle.trim()) > 100) fail(400, 'Title must have 1 to 100 characters')
  const title = redactCards((rawTitle as string).trim())
  const direct = emails.length === 1 && !title
  if (!direct && !title) fail(400, 'A group needs a title')

  const others = await invitees(user, emails)
  const directKey = direct ? [user.id, others[0]!.id].sort().join(':') : null
  if (directKey) {
    const existing = await db.select().from(conversations).where(eq(conversations.directKey, directKey)).get()
    if (existing) return viewFor(existing.id, user.id)
  }
  const id = randomUUID()
  await db.batch([
    db.insert(conversations).values({
      id, title: title || null, directKey, ownerId: direct ? null : user.id, lastActivity: tick(),
    }),
    db.insert(members).values([user, ...others].map((u) => newMember(id, u.id, 0))),
  ])
  return viewFor(id, user.id)
}))

chat.get('/conversations', route(async (user) => {
  const rows = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(eq(members.userId, user.id))
    .orderBy(desc(conversations.lastActivity))
  const list = []
  for (const row of rows) list.push(await view(row.conversation, row.member))
  return { conversations: list }
}))

// --- Members ---

async function ownedGroup(conversationId: string, userId: string) {
  const { conversation } = await membership(conversationId, userId)
  if (conversation.directKey) fail(400, 'This is not a group')
  return conversation
}

chat.post('/conversations/:id/members', route(async (user, req) => {
  const conversation = await ownedGroup(param(req, 'id'), user.id)
  if (conversation.ownerId !== user.id) fail(403, 'Only the owner adds people')
  const email = normalizeEmail(body(req)['email']) ?? fail(400, 'Bad email')
  const [other] = await invitees(user, [email])
  await db.insert(members).values(newMember(conversation.id, other!.id, conversation.lastSeq)).onConflictDoNothing()
  return viewFor(conversation.id, user.id)
}))

chat.delete('/conversations/:id/members/:userId', route(async (user, req) => {
  const conversation = await ownedGroup(param(req, 'id'), user.id)
  const targetId = param(req, 'userId')
  if (targetId !== user.id && conversation.ownerId !== user.id) fail(403, 'Only the owner removes people')
  const removed = await db
    .delete(members)
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, targetId)))
    .returning()
  if (removed.length === 0) fail(404, 'Not a member')
  if (targetId === conversation.ownerId) {
    // The group passes to whoever has been in it longest.
    const next = await db.select().from(members)
      .where(eq(members.conversationId, conversation.id)).orderBy(asc(members.joinedAt)).limit(1).get()
    await db.update(conversations).set({ ownerId: next?.userId ?? null }).where(eq(conversations.id, conversation.id))
  }
  return {}
}))

// --- Messages ---

/** A number from a query string or body that is a whole number of at least 0. */
function wholeNumber(value: unknown, name: string): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : fail(400, `${name} must be a number`)
}

function messageText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || length(value) > 1000) {
    return fail(400, 'A message has 1 to 1000 characters')
  }
  return redactCards(value)
}

chat.get('/conversations/:id/messages', route(async (user, req) => {
  const { conversation, member } = await membership(param(req, 'id'), user.id)
  const before = req.query['before']
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedSeq),
      before === undefined ? undefined : lt(messages.seq, wholeNumber(before, 'before'))))
    .orderBy(desc(messages.seq))
    .limit(50)
  return { messages: await present(rows.reverse(), member.joinedSeq) }
}))

chat.post('/conversations/:id/messages', route(async (user, req) => {
  const { conversation, member } = await membership(param(req, 'id'), user.id)
  const input = body(req)
  const clientId = input['clientId']
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    fail(400, 'clientId must be 1 to 64 letters and digits')
  }
  const text = messageText(input['body'])

  // A repeat after a lost connection gets the message that is already there.
  const existing = await db.select().from(messages)
    .where(and(eq(messages.conversationId, conversation.id), eq(messages.senderId, user.id),
      eq(messages.clientId, clientId as string)))
    .get()
  if (existing) {
    if (existing.seq <= member.joinedSeq) fail(409, 'clientId was already used')
    return { message: await presentOne(existing, member.joinedSeq) }
  }

  const replyTo = input['replyTo'] ?? null
  if (replyTo !== null) {
    const target = typeof replyTo === 'string'
      ? await db.select().from(messages).where(eq(messages.id, replyTo)).get()
      : undefined
    if (!target || target.conversationId !== conversation.id || target.seq <= member.joinedSeq) {
      fail(400, 'replyTo is not a message of this conversation')
    }
  }

  const message: Message = {
    id: randomUUID(),
    conversationId: conversation.id,
    seq: conversation.lastSeq + 1,
    senderId: user.id,
    body: text,
    replyToId: replyTo as string | null,
    clientId: clientId as string,
    createdAt: Date.now(),
    editedAt: null,
    deletedAt: null,
  }
  await db.batch([
    db.insert(messages).values(message),
    db.update(conversations).set({ lastSeq: message.seq, lastActivity: tick() })
      .where(eq(conversations.id, conversation.id)),
  ])
  await publish('message', message)
  return { message: await presentOne(message, member.joinedSeq) }
}))

chat.post('/conversations/:id/read', route(async (user, req) => {
  const { conversation, member } = await membership(param(req, 'id'), user.id)
  const seq = Math.min(wholeNumber(body(req)['seq'], 'seq'), conversation.lastSeq)
  await db.update(members).set({ readSeq: Math.max(member.readSeq, seq) })
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, user.id)))
  return {}
}))

/** The user's own message in a conversation they are still in. */
async function ownMessage(id: string, userId: string) {
  const row = await db
    .select({ message: messages, member: members })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(eq(messages.id, id))
    .get()
  if (!row || row.message.seq <= row.member.joinedSeq) fail(404, 'No such message')
  if (row!.message.senderId !== userId) fail(403, 'Not your message')
  return row!
}

async function change(message: Message, joinedSeq: number, changes: Partial<Message>) {
  await db.update(messages).set(changes).where(eq(messages.id, message.id))
  const changed = { ...message, ...changes }
  await publish('message-changed', changed)
  return { message: await presentOne(changed, joinedSeq) }
}

chat.patch('/messages/:id', route(async (user, req) => {
  const { message, member } = await ownMessage(param(req, 'id'), user.id)
  if (message.deletedAt) fail(409, 'The message was deleted')
  return change(message, member.joinedSeq, { body: messageText(body(req)['body']), editedAt: Date.now() })
}))

chat.delete('/messages/:id', route(async (user, req) => {
  const { message, member } = await ownMessage(param(req, 'id'), user.id)
  if (message.deletedAt) return { message: await presentOne(message, member.joinedSeq) }
  return change(message, member.joinedSeq, { body: '', deletedAt: Date.now() })
}))

// --- Events ---

chat.get('/events', async (req, res) => {
  await exclusive(async () => {
    const { session, user } = await requireSession(req)
    openStream({ res, userId: user.id, sessionId: session.id, expiresAt: session.expiresAt })
  })
})
