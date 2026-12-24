import { randomUUID } from 'node:crypto'
import { and, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { db, writeTransaction } from './db'
import { conversations, members, messages, sessions, users } from './db/schema'
import { currentUser, emailAddress, fail, inputString } from './http'

type User = typeof users.$inferSelect
type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Reader = typeof db | Transaction

const blockedWords = [...new Set((process.env.BLOCKED_WORDS ?? '').split(',').map(word => word.trim()).filter(Boolean))]
  .sort((left, right) => right.length - left.length)
  .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
const blocked = blockedWords.length
  ? new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])(?:${blockedWords.join('|')})(?![\\p{L}\\p{N}\\p{M}_])`, 'giu')
  : null

function messageBody(value: unknown) {
  if (typeof value !== 'string' || value.length === 0 || [...value].length > 500) fail(400, 'Invalid body')
  return blocked ? value.replace(blocked, '***') : value
}

function mayReach(user: User, target: User) {
  return user.role === 'teacher' || target.role === 'teacher' || user.classId === target.classId
}

const membership = (conversationId: string, userId: string) =>
  and(eq(members.conversationId, conversationId), eq(members.userId, userId))

async function access(reader: Reader, id: string, userId: string) {
  const [result] = await reader.select({ conversation: conversations, member: members })
    .from(members).innerJoin(conversations, eq(members.conversationId, conversations.id))
    .where(membership(id, userId))
  if (!result) fail(403, 'Conversation access denied')
  return result
}

async function presentMessages(reader: Reader, rows: Message[], visibility: number) {
  const replyIds = [...new Set(rows.flatMap(row => row.replyTo ? [row.replyTo] : []))]
  const replies = replyIds.length
    ? await reader.select({ id: messages.id, body: messages.body }).from(messages)
      .where(and(inArray(messages.id, replyIds), gt(messages.seq, visibility)))
    : []
  const byId = new Map(replies.map(reply => [reply.id, reply]))
  return rows.map(({ clientId, replyTo, ...message }) => ({
    ...message, replyTo: replyTo ? byId.get(replyTo) ?? null : null,
  }))
}

async function presentConversation(reader: Reader, conversation: Conversation, member: Member) {
  const id = conversation.id
  const people = await reader.select({ userId: users.id, name: users.name })
    .from(members).innerJoin(users, eq(members.userId, users.id)).where(eq(members.conversationId, id))
  const [count] = await reader.select({ unread: sql<number>`count(*)` }).from(messages)
    .where(and(eq(messages.conversationId, id), gt(messages.seq, member.readSeq), ne(messages.senderId, member.userId)))
  const last = await reader.select().from(messages)
    .where(and(eq(messages.conversationId, id), gt(messages.seq, member.joinedSeq)))
    .orderBy(desc(messages.seq)).limit(1)
  const [lastMessage] = await presentMessages(reader, last, member.joinedSeq)
  return { id, title: conversation.title, members: people, unread: count.unread, lastMessage: lastMessage ?? null }
}

const streams = new Map<string, Set<{ response: Response; sessionId: string }>>()

async function broadcast(type: 'message' | 'message-changed', message: Message) {
  const recipients = await db.select().from(members)
    .where(and(eq(members.conversationId, message.conversationId), lt(members.joinedSeq, message.seq)))
  for (const member of recipients) {
    const connections = streams.get(member.userId)
    if (!connections?.size) continue
    const [view] = await presentMessages(db, [message], member.joinedSeq)
    const data = `data: ${JSON.stringify({ type, message: view })}\n\n`
    for (const { response, sessionId } of connections) {
      const [session] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId))
      if (session) response.write(data)
      else response.end()
    }
  }
}

const activity = () => sql<number>`max(${Date.now()}, (select coalesce(max(activity), 0) + 1 from conversations))`

export const chat = Router()

chat.use(async (req, res, next) => {
  res.locals.user = await currentUser(req)
  next()
})

chat.get('/events', (req, res) => {
  const user: User = res.locals.user
  const connection = { response: res, sessionId: req.signedCookies.session as string }
  const connections = streams.get(user.id) ?? new Set<typeof connection>()
  connections.add(connection)
  streams.set(user.id, connections)
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders()
  res.write(': connected\n\n')
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000)
  res.on('close', () => {
    clearInterval(heartbeat)
    connections.delete(connection)
    if (!connections.size) streams.delete(user.id)
  })
})

chat.post('/conversations', async (req, res) => {
  const user: User = res.locals.user
  const { emails, title } = req.body ?? {}
  if (!Array.isArray(emails)) fail(400, 'Invalid emails')
  const addresses = [...new Set(emails.map(emailAddress))]
  const isPrivate = addresses.length === 1 && title === undefined
  const name = isPrivate ? null : inputString(title, 200, 'title')
  if (addresses.includes(user.email)) fail(400, 'You are already a member')
  const targets = addresses.length ? await db.select().from(users).where(inArray(users.email, addresses)) : []
  if (targets.length !== addresses.length || targets.some(target => !mayReach(user, target))) {
    fail(403, 'Recipient unavailable')
  }

  const conversation = await writeTransaction(async tx => {
    const privateKey = isPrivate ? [user.id, targets[0].id].sort().join(':') : null
    const [existing] = privateKey
      ? await tx.select().from(conversations).where(eq(conversations.privateKey, privateKey))
      : []
    const [created] = existing ? [] : await tx.insert(conversations).values({
      id: randomUUID(), title: name, ownerId: user.id, privateKey, activity: activity(),
    }).returning()
    const row = existing ?? created
    await tx.insert(members).values([user, ...targets].map(person => ({
      conversationId: row.id, userId: person.id, joinedSeq: row.seq, readSeq: row.seq,
    }))).onConflictDoNothing()
    const { member } = await access(tx, row.id, user.id)
    return presentConversation(tx, row, member)
  })
  res.json({ conversation })
})

chat.get('/conversations', async (_req, res) => {
  const user: User = res.locals.user
  const rows = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(members.conversationId, conversations.id))
    .where(eq(members.userId, user.id)).orderBy(desc(conversations.activity))
  const result = await Promise.all(rows.map(({ conversation, member }) => presentConversation(db, conversation, member)))
  res.json({ conversations: result })
})

function sequence(value: unknown, minimum: number) {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum) fail(400, 'Invalid sequence')
  return number
}

chat.get('/conversations/:id/messages', async (req, res) => {
  const { member } = await access(db, req.params.id, res.locals.user.id)
  const before = req.query.before === undefined ? undefined : sequence(req.query.before, 0)
  const rows = await db.select().from(messages).where(and(
    eq(messages.conversationId, req.params.id), gt(messages.seq, member.joinedSeq),
    before === undefined ? undefined : lt(messages.seq, before),
  )).orderBy(desc(messages.seq)).limit(50)
  res.json({ messages: await presentMessages(db, rows.reverse(), member.joinedSeq) })
})

chat.post('/conversations/:id/messages', async (req, res) => {
  const user: User = res.locals.user
  const { body, clientId, replyTo } = req.body ?? {}
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(clientId)) fail(400, 'Invalid clientId')

  const result = await writeTransaction(async tx => {
    const { conversation, member } = await access(tx, req.params.id, user.id)
    const [duplicate] = await tx.select().from(messages).where(and(
      eq(messages.conversationId, conversation.id), eq(messages.senderId, user.id), eq(messages.clientId, clientId),
    ))
    if (duplicate) {
      if (duplicate.seq <= member.joinedSeq) fail(409, 'Client ID already used')
      const [view] = await presentMessages(tx, [duplicate], member.joinedSeq)
      return { view, created: null }
    }
    const text = messageBody(body)
    if (replyTo !== undefined && replyTo !== null) {
      if (typeof replyTo !== 'string') fail(400, 'Invalid reply')
      const [reply] = await tx.select().from(messages).where(and(
        eq(messages.id, replyTo), eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedSeq),
      ))
      if (!reply) fail(400, 'Invalid reply')
    }
    const [created] = await tx.insert(messages).values({
      id: randomUUID(), conversationId: conversation.id, senderId: user.id, seq: conversation.seq + 1,
      clientId, body: text, replyTo: replyTo ?? null, createdAt: new Date().toISOString(),
    }).returning()
    await tx.update(conversations).set({ seq: created.seq, activity: activity() }).where(eq(conversations.id, conversation.id))
    const [view] = await presentMessages(tx, [created], member.joinedSeq)
    return { view, created }
  }, async result => {
    if (result.created) await broadcast('message', result.created)
  })
  res.json({ message: result.view })
})

chat.post('/conversations/:id/read', async (req, res) => {
  const seq = sequence(req.body?.seq, 0)
  await writeTransaction(async tx => {
    const { conversation, member } = await access(tx, req.params.id, res.locals.user.id)
    if (seq > conversation.seq) fail(400, 'Invalid sequence')
    await tx.update(members).set({ readSeq: Math.max(member.readSeq, seq) })
      .where(membership(conversation.id, member.userId))
  })
  res.json({})
})

chat.post('/conversations/:id/members', async (req, res) => {
  const user: User = res.locals.user
  const email = emailAddress(req.body?.email)
  await writeTransaction(async tx => {
    const { conversation } = await access(tx, req.params.id, user.id)
    if (conversation.privateKey || conversation.ownerId !== user.id) fail(403, 'Group owner required')
    const [target] = await tx.select().from(users).where(eq(users.email, email))
    if (!target || !mayReach(user, target)) fail(403, 'Recipient unavailable')
    await tx.insert(members).values({
      conversationId: conversation.id, userId: target.id, joinedSeq: conversation.seq, readSeq: conversation.seq,
    }).onConflictDoNothing()
  })
  res.json({})
})

chat.delete('/conversations/:id/members/:userId', async (req, res) => {
  const user: User = res.locals.user
  await writeTransaction(async tx => {
    const { conversation } = await access(tx, req.params.id, user.id)
    if (req.params.userId !== user.id && (conversation.privateKey || conversation.ownerId !== user.id)) {
      fail(403, 'Group owner required')
    }
    const [removed] = await tx.delete(members).where(membership(conversation.id, req.params.userId)).returning()
    if (!removed) fail(404, 'Member not found')
  })
  res.json({})
})

async function changeMessage(req: Request, res: Response, remove: boolean) {
  const user: User = res.locals.user
  const result = await writeTransaction(async tx => {
    const [message] = await tx.select().from(messages).where(eq(messages.id, req.params.id as string))
    if (!message || message.senderId !== user.id) fail(403, 'Message access denied')
    const { member } = await access(tx, message.conversationId, user.id)
    if (message.seq <= member.joinedSeq) fail(403, 'Message access denied')
    if (message.deletedAt && !remove) fail(400, 'Message is deleted')
    const now = new Date().toISOString()
    const changes = remove ? { body: '', deletedAt: now } : { body: messageBody(req.body?.body), editedAt: now }
    const [changed] = message.deletedAt ? [message] : await tx.update(messages).set(changes)
      .where(eq(messages.id, message.id)).returning()
    if (!message.deletedAt) {
      await tx.update(conversations).set({ activity: activity() }).where(eq(conversations.id, message.conversationId))
    }
    const [view] = await presentMessages(tx, [changed], member.joinedSeq)
    return { changed, view, notify: !message.deletedAt }
  }, async result => {
    if (result.notify) await broadcast('message-changed', result.changed)
  })
  res.json(remove ? {} : { message: result.view })
}

chat.patch('/messages/:id', (req, res) => changeMessage(req, res, false))
chat.delete('/messages/:id', (req, res) => changeMessage(req, res, true))
