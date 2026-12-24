import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { db } from './db/index'
import { conversations, listings, members, messages, users } from './db/schema'
import { openStream, sendEvent } from './events'
import { cleanText } from './filter'
import { body, fail, locked, str, tick } from './lib'
import { requireSession } from './session'
import { normalizeEmail } from './users'

const MAX_MEMBERS = 100
const PAGE = 50

type Message = typeof messages.$inferSelect
type Member = typeof members.$inferSelect
type User = typeof users.$inferSelect

export const chat = Router()

// Signed out is a 401 on every chat path, including ones that do not exist.
chat.use(async (req, _res, next) => {
  await requireSession(req)
  next()
})

const me = async (req: Request) => (await requireSession(req)).user
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/** Messages as this member may see them. */
async function present(rows: Message[], viewer: Pick<Member, 'userId' | 'joinSeq'>) {
  const ids = rows.flatMap((m) => (m.replyToId && !m.deletedAt ? [m.replyToId] : []))
  const quoted = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)) : []
  return rows.map((m) => {
    const reply = quoted.find((q) => q.id === m.replyToId)
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      senderId: m.senderId,
      body: m.body,
      // Someone added later gets no text from before they joined, not even as a quote.
      replyTo: reply ? { id: reply.id, body: reply.seq > viewer.joinSeq ? reply.body : '' } : null,
      createdAt: iso(m.createdAt),
      editedAt: iso(m.editedAt),
      deletedAt: iso(m.deletedAt),
      ...(m.senderId === viewer.userId ? { clientId: m.clientId } : {}),
    }
  })
}

const membersOf = (conversationId: string) =>
  db.select().from(members).where(eq(members.conversationId, conversationId))

async function broadcast(type: 'message' | 'message-changed', message: Message) {
  for (const member of await membersOf(message.conversationId)) {
    if (message.seq <= member.joinSeq) continue
    const [view] = await present([message], member)
    sendEvent(member.userId, { type, message: view })
  }
}

/** The conversation and your membership, or 404 so that outsiders learn nothing. */
async function membership(conversationId: string, userId: string) {
  const [row] = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  return row ?? fail(404, 'No such conversation')
}

async function summary(conversationId: string, userId: string) {
  const { conversation, member } = await membership(conversationId, userId)
  const people = await db.select({ userId: users.id, name: users.displayName }).from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversationId))
    .orderBy(asc(members.joinedAt))
  const [last] = await db.select().from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.seq, member.joinSeq)))
    .orderBy(desc(messages.seq)).limit(1)
  const [unread] = await db.select({ n: count() }).from(messages).where(and(
    eq(messages.conversationId, conversationId),
    gt(messages.seq, Math.max(member.joinSeq, member.readSeq)),
    ne(messages.senderId, userId),
    isNull(messages.deletedAt),
  ))
  return {
    activity: Math.max(member.joinedAt, last?.createdAt ?? 0),
    view: {
      id: conversation.id,
      title: conversation.title,
      ownerId: conversation.ownerId,
      members: people,
      unread: unread!.n,
      lastMessage: last ? (await present([last], member))[0]! : null,
    },
  }
}

async function userByEmail(email: unknown): Promise<User> {
  const [user] = await db.select().from(users).where(eq(users.email, normalizeEmail(str(email, 'email'))))
  return user ?? fail(404, 'No account with that email')
}

const hasListed = async (userId: string) =>
  (await db.select({ id: listings.id }).from(listings).where(eq(listings.sellerId, userId)).limit(1)).length > 0

/** Against spam: one of the two must have put up a listing at some point. */
async function mayContact(from: string, to: string) {
  if (!(await hasListed(from)) && !(await hasListed(to))) {
    fail(403, 'One of you has to have listed something first')
  }
}

const newMember = (conversationId: string, userId: string, seq: number) =>
  ({ conversationId, userId, joinSeq: seq, readSeq: seq, joinedAt: tick() })

chat.post('/conversations', async (req, res) => {
  const user = await me(req)
  const input = body(req)
  const emails = input['emails']
  if (!Array.isArray(emails) || !emails.length || emails.length >= MAX_MEMBERS) {
    return fail(400, `emails must list 1 to ${MAX_MEMBERS - 1} people`)
  }
  const rawTitle = input['title']
  const noTitle = rawTitle === undefined || rawTitle === null || (typeof rawTitle === 'string' && !rawTitle.trim())
  const title = noTitle ? null : cleanText(rawTitle, 'title', 80).trim()

  const { id, created } = await locked(async () => {
    const found = new Set<string>()
    for (const email of emails as unknown[]) {
      const other = await userByEmail(email)
      if (other.id !== user.id) found.add(other.id)
    }
    const others = [...found]
    if (!others.length) fail(400, 'Add someone other than yourself')

    const direct = title === null && emails.length === 1
    if (!direct && title === null) fail(400, 'A group needs a title')
    const directKey = direct ? [user.id, others[0]!].sort().join(':') : null
    if (directKey) {
      const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return { id: existing.id, created: false }
    }
    for (const other of others) await mayContact(user.id, other)

    const id = randomUUID()
    await db.batch([
      db.insert(conversations).values({
        id, title, directKey, ownerId: direct ? null : user.id, createdAt: Date.now(),
      }),
      db.insert(members).values([user.id, ...others].map((userId) => newMember(id, userId, 0))),
    ])
    return { id, created: true }
  })
  res.status(created ? 201 : 200).json({ conversation: (await summary(id, user.id)).view })
})

chat.get('/conversations', async (req, res) => {
  const user = await me(req)
  const mine = await db.select().from(members).where(eq(members.userId, user.id))
  const all = []
  for (const m of mine) all.push(await summary(m.conversationId, user.id))
  all.sort((a, b) => b.activity - a.activity)
  res.json({ conversations: all.map((c) => c.view) })
})

/** A non-negative whole number, given as a number or as digits. */
function seqNumber(value: unknown, name: string): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : fail(400, `${name} must be a number`)
}

chat.get('/conversations/:id/messages', async (req, res) => {
  const user = await me(req)
  const { member } = await membership(req.params.id, user.id)
  const before = req.query['before'] === undefined ? null : seqNumber(req.query['before'], 'before')
  const rows = await db.select().from(messages).where(and(
    eq(messages.conversationId, req.params.id),
    gt(messages.seq, member.joinSeq),
    before === null ? undefined : lt(messages.seq, before),
  )).orderBy(desc(messages.seq)).limit(PAGE)
  res.json({ messages: await present(rows.reverse(), member) })
})

chat.post('/conversations/:id/messages', async (req, res) => {
  const user = await me(req)
  const conversationId = req.params.id
  const input = body(req)
  const clientId = str(input['clientId'], 'clientId')
  if (!/^[A-Za-z0-9]{1,64}$/.test(clientId)) fail(400, 'clientId must be up to 64 letters and digits')

  const result = await locked(async () => {
    const { conversation, member } = await membership(conversationId, user.id)
    const [sent] = await db.select().from(messages).where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderId, user.id),
      eq(messages.clientId, clientId),
    ))
    // A retry: answer with what we have, store and announce nothing.
    if (sent) return { status: 200, message: (await present([sent], member))[0]! }

    const text = cleanText(input['body'], 'body')
    let replyToId: string | null = null
    if (input['replyTo'] !== undefined && input['replyTo'] !== null) {
      const [target] = await db.select().from(messages).where(and(
        eq(messages.id, str(input['replyTo'], 'replyTo')),
        eq(messages.conversationId, conversationId),
        gt(messages.seq, member.joinSeq),
      ))
      replyToId = target?.id ?? fail(400, 'replyTo is not a message in this conversation')
    }
    const message: Message = {
      id: randomUUID(), conversationId, seq: conversation.lastSeq + 1, senderId: user.id, clientId,
      body: text, replyToId, createdAt: tick(), editedAt: null, deletedAt: null,
    }
    await db.batch([
      db.insert(messages).values(message),
      db.update(conversations).set({ lastSeq: message.seq }).where(eq(conversations.id, conversationId)),
    ])
    await broadcast('message', message)
    return { status: 201, message: (await present([message], member))[0]! }
  })
  res.status(result.status).json({ message: result.message })
})

chat.post('/conversations/:id/read', async (req, res) => {
  const user = await me(req)
  const seq = seqNumber(body(req)['seq'], 'seq')
  await locked(async () => {
    const { conversation, member } = await membership(req.params.id, user.id)
    await db.update(members)
      .set({ readSeq: Math.max(member.readSeq, Math.min(seq, conversation.lastSeq)) })
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, user.id)))
  })
  res.json({})
})

chat.post('/conversations/:id/members', async (req, res) => {
  const user = await me(req)
  const id = req.params.id
  await locked(async () => {
    const { conversation } = await membership(id, user.id)
    if (conversation.ownerId !== user.id) fail(403, 'Only the owner of a group can add people')
    const other = await userByEmail(body(req)['email'])
    const current = await membersOf(id)
    if (current.some((m) => m.userId === other.id)) return
    if (current.length >= MAX_MEMBERS) fail(400, 'This group is full')
    await mayContact(user.id, other.id)
    await db.insert(members).values(newMember(id, other.id, conversation.lastSeq))
  })
  res.json({ conversation: (await summary(id, user.id)).view })
})

chat.delete('/conversations/:id/members/:userId', async (req, res) => {
  const user = await me(req)
  const { id, userId } = req.params
  await locked(async () => {
    const { conversation } = await membership(id, user.id)
    if (conversation.directKey) fail(400, 'A chat between two people cannot be left')
    if (userId !== user.id && conversation.ownerId !== user.id) fail(403, 'Only the owner can remove people')
    await membership(id, userId)
    await db.delete(members).where(and(eq(members.conversationId, id), eq(members.userId, userId)))
    if (conversation.ownerId === userId) {
      // The longest-standing member takes over.
      const [next] = await db.select().from(members).where(eq(members.conversationId, id))
        .orderBy(asc(members.joinedAt)).limit(1)
      await db.update(conversations).set({ ownerId: next?.userId ?? null }).where(eq(conversations.id, id))
    }
  })
  res.json({})
})

/** Your own message, in a conversation you are still part of. */
async function ownMessage(id: string, userId: string) {
  const [row] = await db.select({ message: messages, member: members }).from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(eq(messages.id, id))
  if (!row || row.message.seq <= row.member.joinSeq) return fail(404, 'No such message')
  if (row.message.senderId !== userId) fail(403, 'That is not your message')
  return row
}

async function change(message: Message, values: Partial<Message>) {
  const changed = { ...message, ...values }
  await db.update(messages).set(values).where(eq(messages.id, message.id))
  await broadcast('message-changed', changed)
  return changed
}

chat.patch('/messages/:id', async (req, res) => {
  const user = await me(req)
  const view = await locked(async () => {
    const { message, member } = await ownMessage(req.params.id, user.id)
    if (message.deletedAt) fail(400, 'This message was deleted')
    const text = cleanText(body(req)['body'], 'body')
    const changed = await change(message, { body: text, editedAt: Date.now() })
    return (await present([changed], member))[0]!
  })
  res.json({ message: view })
})

chat.delete('/messages/:id', async (req, res) => {
  const user = await me(req)
  const view = await locked(async () => {
    const { message, member } = await ownMessage(req.params.id, user.id)
    const gone = message.deletedAt ? message : await change(message, { body: '', deletedAt: Date.now() })
    return (await present([gone], member))[0]!
  })
  res.json({ message: view })
})

chat.get('/events', async (req, res) => {
  const { user, session } = await requireSession(req)
  openStream({ userId: user.id, sessionId: session.id, expiresAt: session.expiresAt, res })
})
