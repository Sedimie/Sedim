import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { Router } from 'express'
import { parseEmail } from './auth'
import { isTeam } from './config'
import { db } from './db'
import { conversations, members, messages, users } from './db/schema'
import { publish, subscribe } from './events'
import { allow, body, fail, length, locked } from './http'
import { removeCards } from './redact'
import { authOf, requireUser, type User } from './session'

type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect

const iso = (time: number | null): string | null => (time === null ? null : new Date(time).toISOString())

/**
 * Messages as one member may see them. `joinSeq` is where that member's history
 * starts: the text of an older message must not reach them through a reply.
 */
async function present(rows: Message[]): Promise<(row: Message, joinSeq: number) => object> {
  const ids = [...new Set(rows.flatMap((r) => (r.replyToId ? [r.replyToId] : [])))]
  const targets = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)) : []
  const byId = new Map(targets.map((t) => [t.id, t]))
  return (row, joinSeq) => {
    const target = row.replyToId ? byId.get(row.replyToId) : undefined
    return {
      id: row.id,
      conversationId: row.conversationId,
      seq: row.seq,
      senderId: row.senderId,
      clientId: row.clientId,
      body: row.body,
      replyTo: target ? { id: target.id, body: target.seq > joinSeq ? target.body : '' } : null,
      createdAt: iso(row.createdAt),
      editedAt: iso(row.editedAt),
      deletedAt: iso(row.deletedAt),
    }
  }
}

async function presentOne(row: Message, joinSeq: number): Promise<object> {
  return (await present([row]))(row, joinSeq)
}

async function broadcast(type: 'message' | 'message-changed', row: Message): Promise<void> {
  const view = await present([row])
  const list = await db.select().from(members).where(eq(members.conversationId, row.conversationId))
  for (const member of list) {
    if (row.seq > member.joinSeq) publish(member.userId, { type, message: view(row, member.joinSeq) })
  }
}

async function describe(conversation: Conversation, mine: Member): Promise<object> {
  const id = conversation.id
  const people = await db.select({ userId: users.id, name: users.name })
    .from(members).innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, id))
  const [unread] = await db.select({ n: count() }).from(messages).where(and(
    eq(messages.conversationId, id),
    gt(messages.seq, Math.max(mine.readSeq, mine.joinSeq)),
    ne(messages.senderId, mine.userId),
    isNull(messages.deletedAt),
  ))
  const [last] = await db.select().from(messages)
    .where(and(eq(messages.conversationId, id), gt(messages.seq, mine.joinSeq)))
    .orderBy(desc(messages.seq)).limit(1)
  return {
    id,
    title: conversation.title,
    members: people,
    unread: unread!.n,
    lastMessage: last ? await presentOne(last, mine.joinSeq) : null,
  }
}

/** The conversation, if this user is in it. Outsiders cannot tell whether it exists. */
async function membership(conversationId: string, userId: string) {
  const [row] = await db.select({ conversation: conversations, mine: members })
    .from(members).innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  return row ?? fail(404, 'Conversation not found')
}

/** The account behind an email, if `actor` may chat with it. */
async function invitee(actor: User, value: unknown): Promise<User> {
  const email = parseEmail(value)
  if (!email) fail(400, 'A valid email is required')
  // Checked before the lookup, so guests cannot probe which guests have accounts.
  if (!isTeam(actor.email) && !isTeam(email)) fail(403, 'Guests can only chat with team members')
  const [user] = await db.select().from(users).where(eq(users.email, email))
  return user ?? fail(404, 'There is no account with this email')
}

function messageBody(value: unknown): string {
  if (typeof value !== 'string' || !value || length(value) > 1000) fail(400, 'A message has 1 to 1000 characters')
  return removeCards(value)
}

let lastActivity = 0
/** Strictly increasing, so the list order is clear even within one millisecond. */
const activity = (): number => (lastActivity = Math.max(Date.now(), lastActivity + 1))

export const chatRouter = Router()
chatRouter.use(requireUser)
// There is no CSRF token here. Cookies are SameSite=Lax, and a JSON body cannot
// be sent from another origin without a preflight, which this server never allows.
chatRouter.use((req, _res, next) => {
  if ((req.method === 'POST' || req.method === 'PATCH') && !req.is('application/json')) {
    fail(415, 'Send JSON')
  }
  next()
})

chatRouter.post('/conversations', async (req, res) => {
  const { user } = authOf(res)
  const input = body(req)
  const emails = input['emails']
  if (!Array.isArray(emails) || !emails.length || emails.length > 100) fail(400, 'emails must list 1 to 100 people')
  const rawTitle = input['title'] ?? ''
  if (typeof rawTitle !== 'string' || length(rawTitle) > 100) fail(400, 'A title has at most 100 characters')
  const title = removeCards(rawTitle.trim())
  const direct = emails.length === 1 && !title
  if (!direct && !title) fail(400, 'A group needs a title')

  const conversation = await locked(async () => {
    const others = new Map<string, User>()
    for (const email of emails) {
      const other = await invitee(user, email)
      if (other.id !== user.id) others.set(other.id, other)
    }
    if (direct && !others.size) fail(400, 'You cannot start a chat with yourself')
    const directKey = direct ? [user.id, ...others.keys()].sort().join(':') : null
    if (directKey) {
      const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return describe(existing, (await membership(existing.id, user.id)).mine)
    }
    const row: Conversation = {
      id: randomUUID(), title: title || null, ownerId: direct ? null : user.id,
      directKey, lastSeq: 0, activityAt: activity(),
    }
    const joined: Member[] = [user.id, ...others.keys()]
      .map((userId) => ({ conversationId: row.id, userId, joinSeq: 0, readSeq: 0 }))
    await db.batch([db.insert(conversations).values(row), db.insert(members).values(joined)])
    return describe(row, joined[0]!)
  })
  res.json({ conversation })
})

chatRouter.get('/conversations', async (_req, res) => {
  const rows = await db.select({ conversation: conversations, mine: members })
    .from(members).innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(eq(members.userId, authOf(res).user.id))
    .orderBy(desc(conversations.activityAt))
  const list: object[] = []
  for (const row of rows) list.push(await describe(row.conversation, row.mine))
  res.json({ conversations: list })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const { mine } = await membership(req.params.id, authOf(res).user.id)
  const before = req.query['before'] === undefined ? null : Number(req.query['before'])
  if (before !== null && !Number.isSafeInteger(before)) fail(400, 'before must be a number')
  const rows = await db.select().from(messages)
    .where(and(
      eq(messages.conversationId, mine.conversationId),
      gt(messages.seq, mine.joinSeq),
      before === null ? undefined : lt(messages.seq, before),
    ))
    .orderBy(desc(messages.seq)).limit(50)
  const view = await present(rows)
  res.json({ messages: rows.reverse().map((row) => view(row, mine.joinSeq)) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const { user } = authOf(res)
  const input = body(req)
  const clientId = input['clientId']
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    fail(400, 'clientId must be 1 to 64 letters and digits')
  }
  const text = messageBody(input['body'])
  const replyTo = input['replyTo'] ?? null
  if (replyTo !== null && typeof replyTo !== 'string') fail(400, 'replyTo must be a message id')

  const message = await locked(async () => {
    const { conversation, mine } = await membership(req.params.id, user.id)
    const [sent] = await db.select().from(messages).where(and(
      eq(messages.conversationId, conversation.id),
      eq(messages.senderId, user.id),
      eq(messages.clientId, clientId),
    ))
    // A retry after a lost connection: the same message, and no second event.
    if (sent) return presentOne(sent, mine.joinSeq)
    if (!allow(`send:${user.id}`, 300, 60_000)) fail(429, 'You are sending too fast')
    if (replyTo !== null) {
      const [target] = await db.select().from(messages)
        .where(and(eq(messages.id, replyTo), eq(messages.conversationId, conversation.id)))
      if (!target || target.seq <= mine.joinSeq) fail(400, 'The message you answer was not found')
    }
    const row: Message = {
      id: randomUUID(), conversationId: conversation.id, seq: conversation.lastSeq + 1, senderId: user.id,
      clientId, body: text, replyToId: replyTo, createdAt: Date.now(), editedAt: null, deletedAt: null,
    }
    await db.batch([
      db.insert(messages).values(row),
      db.update(conversations).set({ lastSeq: row.seq, activityAt: activity() })
        .where(eq(conversations.id, conversation.id)),
    ])
    await broadcast('message', row)
    return presentOne(row, mine.joinSeq)
  })
  res.json({ message })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const seq = body(req)['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) fail(400, 'seq must be a number')
  const { conversation, mine } = await membership(req.params.id, authOf(res).user.id)
  await db.update(members)
    .set({ readSeq: sql`max(${members.readSeq}, ${Math.min(seq, conversation.lastSeq)})` })
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, mine.userId)))
  res.json({})
})

/** A group the user is in and owns. */
async function ownedGroup(conversationId: string, userId: string): Promise<Conversation> {
  const { conversation } = await membership(conversationId, userId)
  if (conversation.directKey) fail(400, 'A one-to-one chat cannot be changed')
  if (conversation.ownerId !== userId) fail(403, 'Only the owner can do this')
  return conversation
}

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const { user } = authOf(res)
  await locked(async () => {
    const group = await ownedGroup(req.params.id, user.id)
    const added = await invitee(user, body(req)['email'])
    await db.insert(members)
      .values({ conversationId: group.id, userId: added.id, joinSeq: group.lastSeq, readSeq: group.lastSeq })
      .onConflictDoNothing()
  })
  res.json({})
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const { user } = authOf(res)
  const { id, userId } = req.params
  await locked(async () => {
    if (userId === user.id) {
      const { conversation } = await membership(id, user.id)
      if (conversation.directKey) fail(400, 'A one-to-one chat cannot be left')
    } else {
      await ownedGroup(id, user.id)
    }
    await db.delete(members).where(and(eq(members.conversationId, id), eq(members.userId, userId)))
  })
  res.json({})
})

/** The user's own message, in a conversation and history they can still see. */
async function ownMessage(id: string, userId: string) {
  const [row] = await db.select({ message: messages, mine: members })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(eq(messages.id, id))
  if (!row || row.message.seq <= row.mine.joinSeq) fail(404, 'Message not found')
  if (row.message.senderId !== userId) fail(403, 'This is not your message')
  return row
}

chatRouter.patch('/messages/:id', async (req, res) => {
  const text = messageBody(body(req)['body'])
  const message = await locked(async () => {
    const { message: old, mine } = await ownMessage(req.params.id, authOf(res).user.id)
    if (old.deletedAt !== null) fail(409, 'This message was deleted')
    const row = { ...old, body: text, editedAt: Date.now() }
    await db.update(messages).set({ body: row.body, editedAt: row.editedAt }).where(eq(messages.id, old.id))
    await broadcast('message-changed', row)
    return presentOne(row, mine.joinSeq)
  })
  res.json({ message })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  await locked(async () => {
    const { message: old } = await ownMessage(req.params.id, authOf(res).user.id)
    if (old.deletedAt !== null) return
    const row = { ...old, body: '', deletedAt: Date.now() }
    await db.update(messages).set({ body: '', deletedAt: row.deletedAt }).where(eq(messages.id, old.id))
    await broadcast('message-changed', row)
  })
  res.json({})
})

chatRouter.get('/events', (_req, res) => {
  const { user, sessionId, expiresAt } = authOf(res)
  subscribe(res, user.id, sessionId, expiresAt)
})
