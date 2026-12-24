import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { randomUUID } from 'node:crypto'
import { parseEmail } from './auth'
import { isTeam } from './config'
import { db, locked } from './db'
import { conversations, members, messages, users } from './db/schema'
import { addStream, send } from './events'
import { body, fail, length, limit } from './http'
import { redactCards } from './redact'
import { requireUser } from './session'

export const chat = Router()

const MAX_MEMBERS = 100

type User = typeof users.$inferSelect
type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect

/** Runs a handler for a logged-in user, one at a time. Events sent inside stay in order. */
const asUser = <T>(req: Request, work: (user: User) => Promise<T>) =>
  locked(async () => work((await requireUser(req)).user))

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/** Messages as one member sees them: a quoted message from before they joined stays blank. */
async function present(rows: Message[], visibleAfter: number) {
  const ids = rows.flatMap((m) => (m.replyTo ? [m.replyTo] : []))
  const quoted = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)) : []
  const byId = new Map(quoted.map((m) => [m.id, m]))
  return rows.map((m) => {
    const q = m.replyTo ? byId.get(m.replyTo) : undefined
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      senderId: m.senderId,
      clientId: m.clientId,
      body: m.body,
      replyTo: q && m.deletedAt === null ? { id: q.id, body: q.seq > visibleAfter ? q.body : '' } : null,
      createdAt: iso(m.createdAt),
      editedAt: iso(m.editedAt),
      deletedAt: iso(m.deletedAt),
    }
  })
}

const presentOne = async (row: Message, visibleAfter: number) => (await present([row], visibleAfter))[0]!

/** Sends a message event to every member who can see the message. */
async function publish(type: 'message' | 'message-changed', row: Message) {
  const rows = await db.select().from(members).where(eq(members.conversationId, row.conversationId))
  for (const member of rows) {
    if (row.seq > member.visibleAfter)
      send(member.userId, { type, message: await presentOne(row, member.visibleAfter) })
  }
}

/** The conversation and the user's membership; 404 for outsiders. */
async function membership(conversationId: unknown, userId: string) {
  const [row] = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, String(conversationId)), eq(members.userId, userId)))
  return row ?? fail(404, 'no such conversation')
}

async function view(conversation: Conversation, member: Member) {
  const people = await db
    .select({ userId: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id))
    .orderBy(asc(members.joinedAt))
  const [counted] = await db
    .select({ unread: sql<number>`count(*)` })
    .from(messages)
    .where(and(
      eq(messages.conversationId, conversation.id),
      gt(messages.seq, Math.max(member.lastReadSeq, member.visibleAfter)),
      ne(messages.senderId, member.userId),
      isNull(messages.deletedAt),
    ))
  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.seq, member.visibleAfter)))
    .orderBy(desc(messages.seq))
    .limit(1)
  return {
    id: conversation.id,
    title: conversation.title,
    members: people,
    unread: counted!.unread,
    lastMessage: last ? await presentOne(last, member.visibleAfter) : null,
    isGroup: conversation.isGroup,
    ownerId: conversation.ownerId,
  }
}

const viewFor = async (conversationId: string, userId: string) => {
  const { conversation, member } = await membership(conversationId, userId)
  return view(conversation, member)
}

/** Looks up the people to talk to and applies the guest rule. */
async function findPeople(actor: User, emails: string[]): Promise<User[]> {
  // Checked on the address alone, so guests learn nothing about which guests exist.
  if (!isTeam(actor.email) && !emails.every(isTeam)) fail(403, 'guests can only chat with team members')
  const found = await db.select().from(users).where(inArray(users.email, emails))
  if (found.length !== emails.length) fail(404, 'no account with that email')
  return found
}

const newMember = (conversationId: string, userId: string, seq: number) => ({
  conversationId,
  userId,
  visibleAfter: seq,
  lastReadSeq: seq,
  joinedAt: Date.now(),
})

let lastStamp = 0
/** A timestamp that never repeats, so "latest activity first" has no ties. */
const activityStamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1))

chat.post('/conversations', async (req, res) => {
  const { status, conversation } = await asUser(req, async (user) => {
    limit(`create:${user.id}`, 100, 60_000)
    const input = body(req)
    const raw = input['emails']
    if (!Array.isArray(raw) || !raw.length || raw.length >= MAX_MEMBERS)
      return fail(400, 'emails must be a list of addresses')
    const parsed = raw.map((e) => parseEmail(e) ?? fail(400, 'invalid email'))
    const emails = [...new Set(parsed)].filter((e) => e !== user.email)
    if (!emails.length) fail(400, 'add someone other than yourself')

    let title: string | null = null
    if (input['title'] !== undefined && input['title'] !== null) {
      title = typeof input['title'] === 'string' ? input['title'].trim() : ''
      if (!title || length(title) > 100) fail(400, 'title must be 1 to 100 characters')
    }
    const isGroup = title !== null || emails.length > 1
    if (isGroup && title === null) fail(400, 'a group needs a title')

    const others = await findPeople(user, emails)
    const directKey = isGroup ? null : [user.id, others[0]!.id].sort().join(':')
    if (directKey) {
      const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return { status: 200, conversation: await viewFor(existing.id, user.id) }
    }
    const id = randomUUID()
    await db.batch([
      db.insert(conversations).values({
        id,
        title,
        isGroup,
        ownerId: isGroup ? user.id : null,
        directKey,
        lastActivity: activityStamp(),
      }),
      db.insert(members).values([user, ...others].map((p) => newMember(id, p.id, 0))),
    ])
    return { status: 201, conversation: await viewFor(id, user.id) }
  })
  res.status(status).json({ conversation })
})

chat.get('/conversations', async (req, res) => {
  const list = await asUser(req, async (user) => {
    const rows = await db
      .select({ conversation: conversations, member: members })
      .from(members)
      .innerJoin(conversations, eq(conversations.id, members.conversationId))
      .where(eq(members.userId, user.id))
      .orderBy(desc(conversations.lastActivity))
    const out = []
    for (const row of rows) out.push(await view(row.conversation, row.member))
    return out
  })
  res.json({ conversations: list })
})

function messageText(value: unknown): string {
  if (typeof value !== 'string' || !value || length(value) > 1000)
    return fail(400, 'body must be 1 to 1,000 characters')
  return redactCards(value)
}

chat.get('/conversations/:id/messages', async (req, res) => {
  const list = await asUser(req, async (user) => {
    const { conversation, member } = await membership(req.params.id, user.id)
    const raw = req.query['before']
    let before = conversation.lastSeq + 1
    if (raw !== undefined) {
      if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) return fail(400, 'before must be a number')
      before = Number(raw)
    }
    const rows = await db
      .select()
      .from(messages)
      .where(and(
        eq(messages.conversationId, conversation.id),
        gt(messages.seq, member.visibleAfter),
        lt(messages.seq, before),
      ))
      .orderBy(desc(messages.seq))
      .limit(50)
    return present(rows.reverse(), member.visibleAfter)
  })
  res.json({ messages: list })
})

chat.post('/conversations/:id/messages', async (req, res) => {
  const result = await asUser(req, async (user) => {
    const { conversation, member } = await membership(req.params.id, user.id)
    const input = body(req)
    const clientId = input['clientId']
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId))
      return fail(400, 'clientId must be 1 to 64 letters or digits')

    // A resend after a lost connection gets the message that was already stored.
    const [existing] = await db.select().from(messages).where(and(
      eq(messages.conversationId, conversation.id),
      eq(messages.senderId, user.id),
      eq(messages.clientId, clientId),
    ))
    if (existing) {
      if (existing.seq <= member.visibleAfter) fail(409, 'clientId was already used')
      return { status: 200, message: await presentOne(existing, member.visibleAfter) }
    }

    limit(`send:${user.id}`, 600, 60_000)
    const text = messageText(input['body'])
    const replyTo = input['replyTo'] ?? null
    if (replyTo !== null) {
      if (typeof replyTo !== 'string') return fail(400, 'replyTo must be a message id')
      const [target] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.id, replyTo), eq(messages.conversationId, conversation.id)))
      if (!target || target.seq <= member.visibleAfter) fail(400, 'replyTo is not a message of this conversation')
    }

    const row: Message = {
      id: randomUUID(),
      conversationId: conversation.id,
      seq: conversation.lastSeq + 1,
      senderId: user.id,
      clientId,
      body: text,
      replyTo,
      createdAt: Date.now(),
      editedAt: null,
      deletedAt: null,
    }
    await db.batch([
      db.insert(messages).values(row),
      db.update(conversations)
        .set({ lastSeq: row.seq, lastActivity: activityStamp() })
        .where(eq(conversations.id, conversation.id)),
    ])
    await publish('message', row)
    return { status: 201, message: await presentOne(row, member.visibleAfter) }
  })
  res.status(result.status).json({ message: result.message })
})

chat.post('/conversations/:id/read', async (req, res) => {
  await asUser(req, async (user) => {
    const { conversation, member } = await membership(req.params.id, user.id)
    const { seq } = body(req)
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return fail(400, 'seq must be a number')
    await db
      .update(members)
      .set({ lastReadSeq: Math.max(member.lastReadSeq, Math.min(seq, conversation.lastSeq)) })
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, user.id)))
  })
  res.json({})
})

chat.post('/conversations/:id/members', async (req, res) => {
  const conversation = await asUser(req, async (user) => {
    const { conversation } = await membership(req.params.id, user.id)
    if (!conversation.isGroup) fail(400, 'people can only be added to a group')
    if (conversation.ownerId !== user.id) fail(403, 'only the owner can add people')
    const email = parseEmail(body(req)['email']) ?? fail(400, 'invalid email')
    const [person] = await findPeople(user, [email])
    const current = await db.select().from(members).where(eq(members.conversationId, conversation.id))
    if (!current.some((m) => m.userId === person!.id)) {
      if (current.length >= MAX_MEMBERS) fail(400, 'the group is full')
      await db.insert(members).values(newMember(conversation.id, person!.id, conversation.lastSeq))
    }
    return viewFor(conversation.id, user.id)
  })
  res.json({ conversation })
})

chat.delete('/conversations/:id/members/:userId', async (req, res) => {
  await asUser(req, async (user) => {
    const { conversation } = await membership(req.params.id, user.id)
    const target = req.params.userId
    if (!conversation.isGroup) fail(400, 'this is not a group')
    if (target !== user.id && conversation.ownerId !== user.id) fail(403, 'only the owner can remove people')
    const all = await db
      .select({ userId: members.userId, email: users.email })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.conversationId, conversation.id))
      .orderBy(asc(members.joinedAt))
    if (!all.some((m) => m.userId === target)) fail(404, 'not a member')

    const remove = db
      .delete(members)
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, target)))
    if (target !== conversation.ownerId) {
      await remove
      return
    }
    // The owner left: the longest-standing team member takes over, else the longest-standing guest.
    const rest = all.filter((m) => m.userId !== target)
    const heir = rest.find((m) => isTeam(m.email)) ?? rest[0]
    await db.batch([
      remove,
      db.update(conversations).set({ ownerId: heir?.userId ?? null }).where(eq(conversations.id, conversation.id)),
    ])
  })
  res.json({})
})

/** A message the user wrote and can still see. */
async function ownMessage(id: unknown, userId: string) {
  const [row] = await db
    .select({ message: messages, member: members })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(eq(messages.id, String(id)))
  if (!row || row.message.seq <= row.member.visibleAfter) return fail(404, 'no such message')
  if (row.message.senderId !== userId) return fail(403, 'this is not your message')
  return row
}

chat.patch('/messages/:id', async (req, res) => {
  const message = await asUser(req, async (user) => {
    const found = await ownMessage(req.params.id, user.id)
    if (found.message.deletedAt !== null) fail(409, 'the message was deleted')
    const text = messageText(body(req)['body'])
    const row = { ...found.message, body: text, editedAt: Date.now() }
    await db.update(messages).set({ body: row.body, editedAt: row.editedAt }).where(eq(messages.id, row.id))
    await publish('message-changed', row)
    return presentOne(row, found.member.visibleAfter)
  })
  res.json({ message })
})

chat.delete('/messages/:id', async (req, res) => {
  const message = await asUser(req, async (user) => {
    const found = await ownMessage(req.params.id, user.id)
    if (found.message.deletedAt !== null) return presentOne(found.message, found.member.visibleAfter)
    const row = { ...found.message, body: '', deletedAt: Date.now() }
    await db.update(messages).set({ body: '', deletedAt: row.deletedAt }).where(eq(messages.id, row.id))
    await publish('message-changed', row)
    return presentOne(row, found.member.visibleAfter)
  })
  res.json({ message })
})

chat.get('/events', async (req, res) => {
  // Registered under the lock, so a logout cannot slip in between check and registration.
  await locked(async () => {
    const { user, session } = await requireUser(req)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    })
    res.write(': connected\n\n')
    addStream({ res, userId: user.id, sessionId: session.id, expiresAt: session.expiresAt })
  })
})
