import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Router, type Request } from 'express'
import { requireSession, sessionStreams } from './auth'
import { db } from './db'
import { conversations, members, messages, sessions, users } from './db/schema'
import { emailAddress, fail, isTeam, ok, route } from './http'

export const chat = Router()
const reply = alias(messages, 'reply')
type Message = typeof messages.$inferSelect
type Membership = typeof members.$inferSelect
type Conversation = typeof conversations.$inferSelect

function nextActivity() {
  return sql<number>`max(${Date.now()}, (select coalesce(max(activity), 0) + 1 from conversations))`
}

function showMessage(message: Message, parent: Message | null, joinedAfter: number) {
  const { clientId, replyId, ...fields } = message
  return { ...fields, replyTo: parent && parent.seq > joinedAfter ? { id: parent.id, body: parent.body } : null }
}

async function showSingleMessage(message: Message, joinedAfter: number) {
  const [parent] = message.replyId
    ? await db.select().from(messages).where(eq(messages.id, message.replyId))
    : []
  return showMessage(message, parent ?? null, joinedAfter)
}

function param(req: Request, name: string) {
  const value = req.params[name]
  if (typeof value !== 'string') fail(400, 'Invalid route parameter')
  return value
}

async function membership(conversationId: string, userId: string) {
  const [result] = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  return result ?? fail(404, 'Conversation not found')
}

async function showConversation(conversation: Conversation, member: Membership) {
  const people = await db.select({ userId: users.id, name: users.name }).from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id))
  const visible = and(eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedAfter))
  const [last] = await db.select({ message: messages, parent: reply }).from(messages)
    .leftJoin(reply, eq(messages.replyId, reply.id))
    .where(visible).orderBy(desc(messages.seq)).limit(1)
  const [{ value: unread }] = await db.select({ value: count() }).from(messages).where(and(
    visible, gt(messages.seq, member.readSeq), ne(messages.senderId, member.userId),
  ))
  return {
    id: conversation.id, title: conversation.title, members: people, unread,
    lastMessage: last ? showMessage(last.message, last.parent, member.joinedAfter) : null,
  }
}

function messageBody(body: unknown) {
  if (typeof body !== 'string' || !body.length || [...body].length > 1000) fail(400, 'Invalid message body')
  return body.replace(/\d(?:[ -]*\d)*/g, redactCardCandidates)
}

function redactCardCandidates(run: string) {
  const groups = [...run.matchAll(/\d+/g)]
  const endsByStart = new Map<number, number>()

  // A run can contain adjacent card numbers. Cover all plausible spans of
  // whole digit groups so an ambiguous separator cannot expose part of a card.
  for (let start = 0; start < groups.length; start++) {
    let digits = 0
    for (let end = start; end < groups.length; end++) {
      digits += groups[end][0].length
      if (digits > 19) break
      if (digits < 13) continue
      endsByStart.set(start, end)
    }
  }

  let result = ''
  let cursor = 0
  for (let group = 0; group < groups.length; group++) {
    let end = endsByStart.get(group)
    if (end === undefined) continue
    result += run.slice(cursor, groups[group].index) + '[card removed]'
    while (group < end) {
      group++
      end = Math.max(end, endsByStart.get(group) ?? group)
    }
    cursor = groups[group].index + groups[group][0].length
  }
  return result + run.slice(cursor)
}

function seqNumber(value: unknown, allowString = false) {
  const seq = allowString && typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) fail(400, 'Invalid sequence number')
  return seq
}

async function broadcast(type: 'message' | 'message-changed', message: Message) {
  if (!sessionStreams.size) return
  const recipients = await db.select({ id: sessions.id, joinedAfter: members.joinedAfter }).from(members)
    .innerJoin(sessions, eq(sessions.userId, members.userId))
    .where(and(eq(members.conversationId, message.conversationId),
      lt(members.joinedAfter, message.seq), gt(sessions.expiresAt, Date.now())))
  const [parent] = message.replyId
    ? await db.select().from(messages).where(eq(messages.id, message.replyId))
    : []
  for (const recipient of recipients) {
    const streams = sessionStreams.get(recipient.id)
    if (!streams?.size) continue
    const event = JSON.stringify({ type, message: showMessage(message, parent ?? null, recipient.joinedAfter) })
    for (const stream of streams) {
      if (stream.writableEnded || stream.destroyed) continue
      if (!stream.write(`data: ${event}\n\n`)) stream.destroy()
    }
  }
}

chat.get('/events', route(async (req, res) => {
  const { session } = await requireSession(req)
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  })
  if (res.destroyed) return
  res.flushHeaders()
  res.write(': connected\n\n')
  const streams = sessionStreams.get(session.id) ?? new Set()
  streams.add(res)
  sessionStreams.set(session.id, streams)
  const heartbeat = setInterval(() => {
    if (Date.now() >= session.expiresAt) res.end()
    else if (!res.write(': heartbeat\n\n')) res.destroy()
  }, 15_000)
  res.once('close', () => {
    clearInterval(heartbeat)
    streams.delete(res)
    if (!streams.size && sessionStreams.get(session.id) === streams) sessionStreams.delete(session.id)
  })
}))

chat.post('/conversations', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { emails, title } = req.body ?? {}
  if (!Array.isArray(emails) || !emails.length) fail(400, 'At least one email is required')
  const parsed = emails.map(emailAddress)
  if (parsed.some(email => !email || email === user.email)) fail(400, 'Invalid participant email')
  const addresses = [...new Set(parsed as string[])]
  const roomTitle = title === undefined ? null : typeof title === 'string' ? title.trim() : ''
  if (roomTitle === '' || (emails.length > 1 && roomTitle === null)) fail(400, 'A group title is required')
  const participants = await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.email, addresses))
  if (participants.length !== addresses.length) fail(404, 'Participant not found')
  if (!isTeam(user.email) && participants.some(person => !isTeam(person.email))) {
    fail(403, 'Guests can only start chats with team members')
  }
  const directKey = roomTitle === null ? [user.id, participants[0].id].sort().join(':') : null
  if (directKey) {
    const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
    if (existing) {
      const { member } = await membership(existing.id, user.id)
      return res.json({ conversation: await showConversation(existing, member) })
    }
  }
  const conversation = await db.transaction(async tx => {
    const id = randomUUID()
    const [created] = await tx.insert(conversations).values({
      id, title: roomTitle, ownerId: directKey ? null : user.id, directKey, activity: nextActivity(),
    }).returning()
    await tx.insert(members).values([user, ...participants].map(person => ({ conversationId: id, userId: person.id })))
    return created
  })
  const { member } = await membership(conversation.id, user.id)
  return res.status(201).json({ conversation: await showConversation(conversation, member) })
}))

chat.get('/conversations', route(async (req, res) => {
  const { user } = await requireSession(req)
  const rooms = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(eq(members.userId, user.id)).orderBy(desc(conversations.activity))
  res.json({ conversations: await Promise.all(rooms.map(({ conversation, member }) => showConversation(conversation, member))) })
}))

chat.get('/conversations/:id/messages', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { member, conversation } = await membership(param(req, 'id'), user.id)
  const before = req.query.before === undefined ? undefined : seqNumber(req.query.before, true)
  const rows = await db.select({ message: messages, parent: reply }).from(messages)
    .leftJoin(reply, eq(messages.replyId, reply.id))
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedAfter),
      before === undefined ? undefined : lt(messages.seq, before)))
    .orderBy(desc(messages.seq)).limit(50)
  res.json({ messages: rows.reverse().map(({ message, parent }) => showMessage(message, parent, member.joinedAfter)) })
}))

chat.post('/conversations/:id/messages', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { conversation, member } = await membership(param(req, 'id'), user.id)
  const { clientId, replyTo } = req.body ?? {}
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(clientId)) fail(400, 'Invalid clientId')
  const [existing] = await db.select().from(messages).where(and(
    eq(messages.conversationId, conversation.id), eq(messages.senderId, user.id), eq(messages.clientId, clientId),
  ))
  if (existing) {
    if (existing.seq <= member.joinedAfter) fail(409, 'Client ID already used')
    return res.json({ message: await showSingleMessage(existing, member.joinedAfter) })
  }
  const body = messageBody(req.body?.body)
  let parent: Message | null = null
  if (replyTo !== undefined && replyTo !== null) {
    if (typeof replyTo !== 'string') fail(400, 'Invalid reply target')
    const [target] = await db.select().from(messages).where(and(
      eq(messages.id, replyTo), eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedAfter),
    ))
    parent = target ?? fail(400, 'Invalid reply target')
  }
  const message = await db.transaction(async tx => {
    const seq = conversation.seq + 1
    await tx.update(conversations).set({ seq, activity: nextActivity() }).where(eq(conversations.id, conversation.id))
    const [created] = await tx.insert(messages).values({
      id: randomUUID(), conversationId: conversation.id, seq, senderId: user.id, clientId,
      body, replyId: parent?.id, createdAt: new Date().toISOString(),
    }).returning()
    return created
  })
  await broadcast('message', message)
  return res.status(201).json({ message: showMessage(message, parent, member.joinedAfter) })
}))

chat.post('/conversations/:id/read', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { conversation, member } = await membership(param(req, 'id'), user.id)
  const seq = seqNumber(req.body?.seq)
  await db.update(members).set({ readSeq: Math.max(member.readSeq, Math.min(seq, conversation.seq)) })
    .where(and(eq(members.userId, user.id), eq(members.conversationId, conversation.id)))
  return ok(res)
}))

chat.post('/conversations/:id/members', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { conversation } = await membership(param(req, 'id'), user.id)
  if (conversation.ownerId !== user.id) fail(403, 'Only group owners can add members')
  const email = emailAddress(req.body?.email)
  if (!email) fail(400, 'Invalid email')
  if (!isTeam(user.email) && !isTeam(email)) fail(403, 'Guests can only add team members')
  const [person] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
  if (!person) fail(404, 'Participant not found')
  await db.insert(members).values({
    conversationId: conversation.id, userId: person.id, joinedAfter: conversation.seq, readSeq: conversation.seq,
  }).onConflictDoNothing()
  return ok(res)
}))

chat.delete('/conversations/:id/members/:userId', route(async (req, res) => {
  const { user } = await requireSession(req)
  const { conversation } = await membership(param(req, 'id'), user.id)
  if (!conversation.ownerId) fail(400, 'Membership can only change in group conversations')
  if (conversation.ownerId !== user.id && param(req, 'userId') !== user.id) {
    fail(403, 'Only group owners can remove other members')
  }
  await db.delete(members).where(and(eq(members.conversationId, conversation.id), eq(members.userId, param(req, 'userId'))))
  return ok(res)
}))

async function ownMessage(req: Request) {
  const { user } = await requireSession(req)
  const [message] = await db.select().from(messages).where(eq(messages.id, param(req, 'id')))
  if (!message) fail(404, 'Message not found')
  const { member } = await membership(message.conversationId, user.id)
  if (message.seq <= member.joinedAfter) fail(404, 'Message not found')
  if (message.senderId !== user.id) fail(403, 'Only the sender can change this message')
  return { message, member }
}

chat.patch('/messages/:id', route(async (req, res) => {
  const { message, member } = await ownMessage(req)
  if (message.deletedAt) fail(409, 'Message was deleted')
  const [updated] = await db.update(messages).set({ body: messageBody(req.body?.body), editedAt: new Date().toISOString() })
    .where(eq(messages.id, message.id)).returning()
  await broadcast('message-changed', updated)
  return res.json({ message: await showSingleMessage(updated, member.joinedAfter) })
}))

chat.delete('/messages/:id', route(async (req, res) => {
  const { message } = await ownMessage(req)
  if (!message.deletedAt) {
    const [updated] = await db.update(messages).set({ body: '', deletedAt: new Date().toISOString() })
      .where(eq(messages.id, message.id)).returning()
    await broadcast('message-changed', updated)
  }
  return ok(res)
}))
