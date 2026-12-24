import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { db } from './db/index'
import { conversations, members, messages, users } from './db/schema'
import { openStream, sendEvent } from './events'
import { charCount, HttpError, jsonBody, parseEmail } from './lib/http'
import { limit } from './lib/limit'
import { exclusive } from './lib/lock'
import { redactCards } from './redact'
import { isTeam, requireUser, type User } from './session'

type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect

export const chat = Router()

/**
 * These routes take no CSRF token. A page on another origin cannot send a JSON content
 * type or a DELETE without a CORS preflight (which we never grant), so require that.
 */
chat.use((req, _res, next) => {
  if ((req.method === 'POST' || req.method === 'PATCH') && !req.is('application/json')) {
    throw new HttpError(415, 'Send JSON with Content-Type: application/json')
  }
  next()
})

/** Authenticates, then runs the handler alone so that permissions cannot change under it. */
async function asUser<T>(req: Request, handler: (user: User) => Promise<T>): Promise<T> {
  await requireUser(req)
  return exclusive(async () => handler((await requireUser(req)).user))
}

const param = (req: Request, name: string) => String(req.params[name])
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

let lastStamp = 0
/** Milliseconds that always increase, so that "latest activity first" has no ties. */
const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1))

/** The conversation and the caller's membership, or 404 so that outsiders learn nothing. */
async function membership(conversationId: string, userId: string) {
  const [row] = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  if (!row) throw new HttpError(404, 'No such conversation')
  return row
}

const memberRows = (conversationId: string) =>
  db.select().from(members).where(eq(members.conversationId, conversationId))

/** Messages as one viewer may see them: no quotes from before they joined. */
async function present(rows: Message[], viewer: Pick<Member, 'fromSeq'>) {
  const ids = [...new Set(rows.flatMap((m) => (m.replyToId ? [m.replyToId] : [])))]
  const quoted = ids.length ? await db.select().from(messages).where(inArray(messages.id, ids)) : []
  const byId = new Map(quoted.map((m) => [m.id, m]))
  return rows.map((m) => {
    const target = m.replyToId ? byId.get(m.replyToId) : undefined
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      senderId: m.senderId,
      clientId: m.clientId,
      body: m.body,
      replyTo: target && target.seq > viewer.fromSeq ? { id: target.id, body: target.body } : null,
      createdAt: iso(m.createdAt),
      editedAt: iso(m.editedAt),
      deletedAt: iso(m.deletedAt),
    }
  })
}

const presentOne = async (row: Message, viewer: Pick<Member, 'fromSeq'>) => (await present([row], viewer))[0]!

async function broadcast(type: 'message' | 'message-changed', row: Message) {
  for (const member of await memberRows(row.conversationId)) {
    if (row.seq > member.fromSeq) sendEvent(member.userId, { type, message: await presentOne(row, member) })
  }
}

async function describe(conversation: Conversation, viewer: Member) {
  const people = await db
    .select({ userId: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id))
    .orderBy(sql`members.rowid`)
  const visible = and(eq(messages.conversationId, conversation.id), gt(messages.seq, viewer.fromSeq))
  const [last] = await db.select().from(messages).where(visible).orderBy(desc(messages.seq)).limit(1)
  const [unread] = await db
    .select({ n: count() })
    .from(messages)
    .where(and(visible, gt(messages.seq, viewer.readSeq), ne(messages.senderId, viewer.userId), isNull(messages.deletedAt)))
  return {
    id: conversation.id,
    title: conversation.title,
    members: people,
    unread: unread!.n,
    lastMessage: last ? await presentOne(last, viewer) : null,
  }
}

const describeFor = async (conversationId: string, userId: string) => {
  const { conversation, member } = await membership(conversationId, userId)
  return describe(conversation, member)
}

/** Looks up someone the caller wants to chat with, applying the team/guest rule first. */
async function invitee(caller: User, email: string): Promise<User> {
  // Checked before the lookup, so guests cannot probe which other guests have accounts.
  if (!isTeam(caller.email) && !isTeam(email)) throw new HttpError(403, 'Guests can only add team members')
  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (!user) throw new HttpError(404, 'No account with that email')
  return user
}

chat.post('/conversations', async (req, res) => {
  const conversation = await asUser(req, async (me) => {
    const body = jsonBody(req)
    const raw = body['emails']
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
      throw new HttpError(400, 'emails must list 1 to 100 addresses')
    }
    const emails = [
      ...new Set(
        raw.map((value) => {
          const email = parseEmail(value)
          if (!email) throw new HttpError(400, 'Invalid email address')
          return email
        }),
      ),
    ].filter((email) => email !== me.email)
    if (emails.length === 0) throw new HttpError(400, 'Name someone other than yourself')

    const rawTitle = body['title'] ?? null
    let title: string | null = null
    if (rawTitle !== null) {
      title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
      if (!title || charCount(title) > 100) throw new HttpError(400, 'The title needs 1 to 100 characters')
    }
    const isGroup = emails.length > 1 || title !== null
    if (isGroup && title === null) throw new HttpError(400, 'A group needs a title')

    const others: User[] = []
    for (const email of emails) others.push(await invitee(me, email))

    const directKey = isGroup ? null : [me.id, others[0]!.id].sort().join(':')
    if (directKey) {
      const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return describeFor(existing.id, me.id)
    }
    limit(`new-chat:${me.id}`, 100, 60 * 60_000)

    const id = randomUUID()
    await db.batch([
      db.insert(conversations).values({ id, isGroup, title, ownerId: me.id, directKey, lastActivity: stamp() }),
      db
        .insert(members)
        .values([me, ...others].map((u) => ({ conversationId: id, userId: u.id, fromSeq: 0, readSeq: 0 }))),
    ])
    return describeFor(id, me.id)
  })
  res.json({ conversation })
})

chat.get('/conversations', async (req, res) => {
  const list = await asUser(req, async (me) => {
    const rows = await db
      .select({ conversation: conversations, member: members })
      .from(members)
      .innerJoin(conversations, eq(conversations.id, members.conversationId))
      .where(eq(members.userId, me.id))
      .orderBy(desc(conversations.lastActivity))
    const result = []
    for (const row of rows) result.push(await describe(row.conversation, row.member))
    return result
  })
  res.json({ conversations: list })
})

chat.get('/conversations/:id/messages', async (req, res) => {
  const list = await asUser(req, async (me) => {
    const { member } = await membership(param(req, 'id'), me.id)
    const before = req.query['before']
    if (before !== undefined && (typeof before !== 'string' || !/^\d{1,15}$/.test(before))) {
      throw new HttpError(400, 'before must be a message number')
    }
    const rows = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, member.conversationId),
          gt(messages.seq, member.fromSeq),
          before === undefined ? undefined : lt(messages.seq, Number(before)),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(50)
    return present(rows.reverse(), member)
  })
  res.json({ messages: list })
})

/** Validates the text and removes card numbers. Every stored body goes through here. */
function messageText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || charCount(value) > 1000) {
    throw new HttpError(400, 'A message needs 1 to 1,000 characters')
  }
  return redactCards(value)
}

chat.post('/conversations/:id/messages', async (req, res) => {
  const message = await asUser(req, async (me) => {
    const { conversation, member } = await membership(param(req, 'id'), me.id)
    const { body, clientId, replyTo = null } = jsonBody(req)
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
      throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
    }

    // A repeat of a message that already arrived.
    const [sent] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversation.id),
          eq(messages.senderId, me.id),
          eq(messages.clientId, clientId),
        ),
      )
    if (sent) return presentOne(sent, member)

    const text = messageText(body)
    if (replyTo !== null) {
      const [target] =
        typeof replyTo === 'string'
          ? await db
              .select()
              .from(messages)
              .where(and(eq(messages.id, replyTo), eq(messages.conversationId, conversation.id)))
          : []
      if (!target || target.seq <= member.fromSeq) throw new HttpError(400, 'No such message to reply to')
    }
    limit(`send:${me.id}`, 120, 60_000)

    const row: Message = {
      id: randomUUID(),
      conversationId: conversation.id,
      seq: conversation.lastSeq + 1,
      senderId: me.id,
      clientId,
      body: text,
      replyToId: replyTo as string | null,
      createdAt: Date.now(),
      editedAt: null,
      deletedAt: null,
    }
    await db.batch([
      db.insert(messages).values(row),
      db
        .update(conversations)
        .set({ lastSeq: row.seq, lastActivity: stamp() })
        .where(eq(conversations.id, conversation.id)),
    ])
    await broadcast('message', row)
    return presentOne(row, member)
  })
  res.json({ message })
})

chat.post('/conversations/:id/read', async (req, res) => {
  await asUser(req, async (me) => {
    const { conversation, member } = await membership(param(req, 'id'), me.id)
    const { seq } = jsonBody(req)
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
      throw new HttpError(400, 'seq must be a message number')
    }
    await db
      .update(members)
      .set({ readSeq: Math.max(member.readSeq, Math.min(seq, conversation.lastSeq)) })
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, me.id)))
  })
  res.json({})
})

async function ownedGroup(conversationId: string, userId: string) {
  const { conversation } = await membership(conversationId, userId)
  if (!conversation.isGroup) throw new HttpError(400, 'A one-to-one conversation has fixed members')
  return conversation
}

chat.post('/conversations/:id/members', async (req, res) => {
  const conversation = await asUser(req, async (me) => {
    const group = await ownedGroup(param(req, 'id'), me.id)
    if (group.ownerId !== me.id) throw new HttpError(403, 'Only the owner adds people')
    const email = parseEmail(jsonBody(req)['email'])
    if (!email) throw new HttpError(400, 'Invalid email address')
    const user = await invitee(me, email)
    // Adding a current member again must not hide their history.
    await db
      .insert(members)
      .values({ conversationId: group.id, userId: user.id, fromSeq: group.lastSeq, readSeq: group.lastSeq })
      .onConflictDoNothing()
    return describeFor(group.id, me.id)
  })
  res.json({ conversation })
})

chat.delete('/conversations/:id/members/:userId', async (req, res) => {
  await asUser(req, async (me) => {
    const group = await ownedGroup(param(req, 'id'), me.id)
    const userId = param(req, 'userId')
    if (userId !== me.id && group.ownerId !== me.id) throw new HttpError(403, 'Only the owner removes people')
    const removed = await db
      .delete(members)
      .where(and(eq(members.conversationId, group.id), eq(members.userId, userId)))
      .returning()
    if (removed.length === 0) throw new HttpError(404, 'No such member')
  })
  res.json({})
})

/** The caller's own message in a conversation they are still in and can see. */
async function ownMessage(messageId: string, userId: string) {
  const [row] = await db.select().from(messages).where(eq(messages.id, messageId))
  if (row) {
    const [member] = await db
      .select()
      .from(members)
      .where(and(eq(members.conversationId, row.conversationId), eq(members.userId, userId)))
    if (member && row.seq > member.fromSeq) {
      if (row.senderId !== userId) throw new HttpError(403, 'You can only change your own messages')
      return { row, member }
    }
  }
  throw new HttpError(404, 'No such message')
}

async function change(row: Message, values: Partial<Message>): Promise<Message> {
  const changed = { ...row, ...values }
  await db.update(messages).set(values).where(eq(messages.id, row.id))
  await broadcast('message-changed', changed)
  return changed
}

chat.patch('/messages/:id', async (req, res) => {
  const message = await asUser(req, async (me) => {
    const { row, member } = await ownMessage(param(req, 'id'), me.id)
    if (row.deletedAt !== null) throw new HttpError(400, 'That message was deleted')
    const text = messageText(jsonBody(req)['body'])
    limit(`send:${me.id}`, 120, 60_000)
    return presentOne(await change(row, { body: text, editedAt: Date.now() }), member)
  })
  res.json({ message })
})

chat.delete('/messages/:id', async (req, res) => {
  await asUser(req, async (me) => {
    const { row } = await ownMessage(param(req, 'id'), me.id)
    if (row.deletedAt === null) await change(row, { body: '', deletedAt: Date.now() })
  })
  res.json({})
})

chat.get('/events', async (req, res) => {
  await requireUser(req)
  // Under the lock, so a logout cannot slip between the check and the registration.
  await exclusive(async () => {
    const { session } = await requireUser(req)
    if (!res.destroyed) openStream(res, session)
  })
})
