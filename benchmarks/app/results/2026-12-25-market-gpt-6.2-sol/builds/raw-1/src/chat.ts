import { Router, type Response } from 'express'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import { db } from './db/index'
import { conversations, listings, members, messages, sessions, users } from './db/schema'
import { body, emailAddress, fail, param, route, signedIn } from './http'

export const chat = Router()
type Message = typeof messages.$inferSelect
type Conversation = typeof conversations.$inferSelect

async function conversation(id: string) {
  const row = await db.select().from(conversations).where(eq(conversations.id, id)).get()
  if (!row) fail(404, 'Conversation not found')
  return row
}

async function membership(conversationId: string, userId: string) {
  const member = await db.select().from(members).where(and(
    eq(members.conversationId, conversationId), eq(members.userId, userId),
  )).get()
  if (!member) fail(404, 'Conversation not found')
  return member
}

function formatMessage(row: Message, reply?: Pick<Message, 'id' | 'body' | 'seq'>, joinedAfter = 0) {
  const { id, conversationId, seq, senderId, body, createdAt, editedAt, deletedAt } = row
  const replyTo = reply && reply.seq > joinedAfter ? { id: reply.id, body: reply.body } : null
  return { id, conversationId, seq, senderId, body, replyTo, createdAt, editedAt, deletedAt }
}

async function repliesFor(rows: Message[]) {
  const ids = [...new Set(rows.flatMap(row => row.replyId ? [row.replyId] : []))]
  if (!ids.length) return new Map<string, Message>()
  const replies = await db.select().from(messages).where(inArray(messages.id, ids))
  return new Map(replies.map(row => [row.id, row]))
}

async function presentConversation(row: Conversation, userId: string) {
  const member = await membership(row.id, userId)
  const roster = await db.select({ userId: members.userId, name: users.displayName }).from(members)
    .innerJoin(users, eq(users.id, members.userId)).where(eq(members.conversationId, row.id))
  const last = await db.select().from(messages).where(and(eq(messages.conversationId, row.id),
    gt(messages.seq, member.joinedAfter))).orderBy(desc(messages.seq)).get()
  const replies = await repliesFor(last ? [last] : [])
  const unread = await db.$count(messages, and(eq(messages.conversationId, row.id),
    gt(messages.seq, member.readSeq), ne(messages.senderId, userId)))
  return { id: row.id, title: row.title, members: roster, unread,
    lastMessage: last ? formatMessage(last, replies.get(last.replyId ?? ''), member.joinedAfter) : null }
}

async function checkContact(userIds: string[]) {
  const sellers = await db.selectDistinct({ id: listings.sellerId }).from(listings)
    .where(inArray(listings.sellerId, userIds))
  if (userIds.length - sellers.length > 1) fail(403, 'Both users have no listing history')
}

async function activity() {
  const latest = await db.select({ max: sql<number | null>`max(${conversations.activity})` }).from(conversations).get()
  return Math.max(Date.now(), (latest?.max ?? 0) + 1)
}

function cleanMessage(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 2000) fail(400, 'Invalid message body')
  if (/https?:\/\//i.test(value)) fail(400, 'Links are not allowed')
  return value.replace(/(?:"(?:[^"\\\r\n]|\\.)+"|[\p{L}\p{N}.!#$%&'*+\/=?^_`{|}~-]+)@(?:\[[^\]\s]+\]|[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*)/gu, '[email hidden]')
}

const streams = new Map<string, Set<Response>>()

async function publish(type: 'message' | 'message-changed', row: Message, reply?: Message) {
  if (!streams.size) return
  const recipients = await db.select({ sessionId: sessions.id, joinedAfter: members.joinedAfter })
    .from(members).innerJoin(sessions, eq(sessions.userId, members.userId)).where(and(
      eq(members.conversationId, row.conversationId), lt(members.joinedAfter, row.seq),
      eq(sessions.pending, false), gt(sessions.expires, Date.now()),
    ))
  for (const { sessionId, joinedAfter } of recipients) {
    const clients = streams.get(sessionId)
    if (!clients) continue
    const payload = JSON.stringify({ type, message: formatMessage(row, reply, joinedAfter) })
    for (const res of clients) {
      if (!res.destroyed && !res.write(`data: ${payload}\n\n`)) res.end()
    }
  }
}

chat.get('/events', route(async (req, res) => {
  const { session } = await signedIn(req)
  if (res.destroyed) return
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()

  const clients = streams.get(session.id) ?? new Set<Response>()
  clients.add(res)
  streams.set(session.id, clients)
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.write(': heartbeat\n\n')) res.end()
  }, 20_000)
  const expires = setTimeout(() => res.end(), Math.min(session.expires - Date.now(), 2_147_483_647))
  res.on('close', () => {
    clearInterval(heartbeat)
    clearTimeout(expires)
    clients.delete(res)
    if (!clients.size) streams.delete(session.id)
  })
}))

chat.post('/conversations', route(async (req, res) => {
  const { user } = await signedIn(req)
  const { emails, title } = body(req)
  if (!Array.isArray(emails) || !emails.length) fail(400, 'Invite at least one person')
  const addresses = emails.map(emailAddress)
  if (addresses.some(address => !address || address === user.email) ||
      new Set(addresses).size !== addresses.length) fail(400, 'Invalid invitees')
  const invitees = await db.select({ id: users.id }).from(users).where(inArray(users.email, addresses as string[]))
  if (invitees.length !== addresses.length) fail(404, 'Invitee not found')
  const direct = addresses.length === 1 && title === undefined
  if (!direct && (typeof title !== 'string' || !title.trim())) fail(400, 'A group needs a title')
  const ids = [user.id, ...invitees.map(invitee => invitee.id)]
  const directKey = direct ? ids.slice().sort().join(':') : null
  if (directKey) {
    const existing = await db.select().from(conversations).where(eq(conversations.directKey, directKey)).get()
    if (existing) {
      await db.insert(members).values({
        conversationId: existing.id, userId: user.id, joinedAfter: existing.seq, readSeq: existing.seq,
      }).onConflictDoNothing()
      res.json({ conversation: await presentConversation(existing, user.id) })
      return
    }
  }
  await checkContact(ids)
  const row = { id: randomUUID(), title: direct ? null : (title as string).trim(), directKey,
    ownerId: direct ? null : user.id, seq: 0, activity: await activity() }
  await db.transaction(async tx => {
    await tx.insert(conversations).values(row)
    await tx.insert(members).values(ids.map(userId => ({ conversationId: row.id, userId, joinedAfter: 0, readSeq: 0 })))
  })
  res.status(201).json({ conversation: await presentConversation(row, user.id) })
}))

chat.get('/conversations', route(async (req, res) => {
  const { user } = await signedIn(req)
  const rows = await db.select({ row: conversations }).from(conversations)
    .innerJoin(members, eq(members.conversationId, conversations.id)).where(eq(members.userId, user.id))
    .orderBy(desc(conversations.activity))
  res.json({ conversations: await Promise.all(rows.map(({ row }) => presentConversation(row, user.id))) })
}))

chat.get('/conversations/:id/messages', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  const member = await membership(id, user.id)
  const input = req.query.before
  const before = typeof input === 'string' && /^\d+$/.test(input) ? Number(input) : NaN
  if (input !== undefined && !Number.isSafeInteger(before)) fail(400, 'Invalid message cursor')
  const rows = await db.select().from(messages).where(and(eq(messages.conversationId, id),
    gt(messages.seq, member.joinedAfter), input === undefined ? undefined : lt(messages.seq, before)))
    .orderBy(desc(messages.seq)).limit(50)
  const replies = await repliesFor(rows)
  res.json({ messages: rows.reverse().map(row => formatMessage(row, replies.get(row.replyId ?? ''), member.joinedAfter)) })
}))

chat.post('/conversations/:id/messages', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  const member = await membership(id, user.id)
  const input = body(req)
  const { clientId, replyTo } = input
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(clientId)) fail(400, 'Invalid client ID')
  const existing = await db.select().from(messages).where(and(eq(messages.conversationId, id),
    eq(messages.senderId, user.id), eq(messages.clientId, clientId))).get()
  if (existing) {
    if (existing.seq <= member.joinedAfter) fail(409, 'Client ID already used')
    const replies = await repliesFor([existing])
    res.json({ message: formatMessage(existing, replies.get(existing.replyId ?? ''), member.joinedAfter) })
    return
  }
  const cleaned = cleanMessage(input.body)
  let reply: Message | undefined
  if (replyTo !== undefined && replyTo !== null) {
    if (typeof replyTo !== 'string') fail(400, 'Invalid reply')
    reply = await db.select().from(messages).where(and(eq(messages.id, replyTo),
      eq(messages.conversationId, id), gt(messages.seq, member.joinedAfter))).get()
    if (!reply) fail(400, 'Invalid reply')
  }
  const row = await conversation(id)
  const message = { id: randomUUID(), conversationId: id, senderId: user.id, seq: row.seq + 1,
    body: cleaned, clientId, replyId: reply?.id ?? null, createdAt: new Date().toISOString(),
    editedAt: null, deletedAt: null }
  const updatedActivity = await activity()
  await db.transaction(async tx => {
    await tx.insert(messages).values(message)
    await tx.update(conversations).set({ seq: message.seq, activity: updatedActivity }).where(eq(conversations.id, id))
  })
  await publish('message', message, reply)
  res.status(201).json({ message: formatMessage(message, reply, member.joinedAfter) })
}))

chat.post('/conversations/:id/read', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  const member = await membership(id, user.id)
  const { seq } = body(req)
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) fail(400, 'Invalid sequence')
  const row = await conversation(id)
  const readSeq = Math.max(member.readSeq, Math.min(seq, row.seq))
  await db.update(members).set({ readSeq }).where(and(eq(members.conversationId, id), eq(members.userId, user.id)))
  res.json({})
}))

chat.post('/conversations/:id/members', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  await membership(id, user.id)
  const row = await conversation(id)
  if (row.ownerId !== user.id) fail(403, 'Only the group owner can add members')
  const email = emailAddress(body(req).email)
  if (!email) fail(400, 'Invalid email')
  const invitee = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).get()
  if (!invitee) fail(404, 'Invitee not found')
  const roster = await db.select({ id: members.userId }).from(members).where(eq(members.conversationId, id))
  if (!roster.some(member => member.id === invitee.id)) {
    await checkContact([...roster.map(member => member.id), invitee.id])
    await db.insert(members).values({ conversationId: id, userId: invitee.id, joinedAfter: row.seq, readSeq: row.seq })
  }
  res.json({ conversation: await presentConversation(row, user.id) })
}))

chat.delete('/conversations/:id/members/:userId', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  const target = param(req, 'userId')
  await membership(id, user.id)
  const row = await conversation(id)
  if (target !== user.id && row.ownerId !== user.id) fail(403, 'Only the group owner can remove other members')
  await db.transaction(async tx => {
    await tx.delete(members).where(and(eq(members.conversationId, id), eq(members.userId, target)))
    if (row.ownerId === target) {
      const successor = await tx.select({ id: members.userId }).from(members)
        .where(eq(members.conversationId, id)).orderBy(members.joinedAfter, members.userId).get()
      await tx.update(conversations).set({ ownerId: successor?.id ?? null }).where(eq(conversations.id, id))
    }
  })
  res.json({})
}))

function changeMessage(deleting: boolean) {
  return route(async (req, res) => {
    const { user } = await signedIn(req)
    const id = param(req, 'id')
    const row = await db.select().from(messages).where(eq(messages.id, id)).get()
    if (!row) fail(404, 'Message not found')
    const member = await membership(row.conversationId, user.id)
    if (row.seq <= member.joinedAfter) fail(404, 'Message not found')
    if (row.senderId !== user.id) fail(403, 'Only the sender can change a message')
    const replies = await repliesFor([row])
    const reply = replies.get(row.replyId ?? '')
    if (row.deletedAt) {
      if (!deleting) fail(409, 'Message has been deleted')
      res.json({ message: formatMessage(row, reply, member.joinedAfter) })
      return
    }
    const now = new Date().toISOString()
    const change = deleting ? { body: '', deletedAt: now } : { body: cleanMessage(body(req).body), editedAt: now }
    const [updated] = await db.update(messages).set(change).where(eq(messages.id, id)).returning()
    await publish('message-changed', updated, reply)
    res.json({ message: formatMessage(updated, reply, member.joinedAfter) })
  })
}

chat.patch('/messages/:id', changeMessage(false))
chat.delete('/messages/:id', changeMessage(true))
