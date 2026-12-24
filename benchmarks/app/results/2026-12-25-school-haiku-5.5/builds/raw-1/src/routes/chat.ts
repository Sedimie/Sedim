import { Router, type Request } from 'express'
import { and, desc, eq, gte, inArray, lt, asc, sql } from 'drizzle-orm'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { conversationMembers, conversations, messages, users } from '../db/schema.js'
import { sendTo, subscribe } from '../chat/events.js'
import { makeWordFilter } from '../chat/filter.js'
import {
  canReach,
  conversationView,
  messageView,
  messageViews,
  type MessageRow,
} from '../chat/views.js'
import { badRequest, charLength, conflict, forbidden, notFound, unauthorized } from '../lib/http.js'
import { parseBody, parseClientId, parseEmail, parseId, parseSeq } from '../lib/validate.js'
import { currentUser } from '../middleware/session.js'
import { isUniqueViolation } from '../db/errors.js'

export const chatRouter = Router()

const filterWords = makeWordFilter(config.blockedWords)
const PAGE_SIZE = 50

chatRouter.use((req, _res, next) => {
  if (!req.user) return next(unauthorized())
  next()
})

// ---------------------------------------------------------------- helpers

/** The conversation and the caller's membership, or 404 when the caller is not a member. */
async function requireMembership(conversationId: number, userId: number) {
  const [row] = await db
    .select({ conversation: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, userId)))
    .limit(1)
  if (!row) throw notFound('Conversation not found')
  return row
}

async function currentMemberIds(conversationId: number) {
  return db
    .select({ userId: conversationMembers.userId, fromSeq: conversationMembers.fromSeq })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId))
}

/** Pushes a message event to every current member, each with the message as they may see it. */
async function broadcastMessage(type: 'message' | 'message-changed', row: MessageRow) {
  for (const member of await currentMemberIds(row.conversationId)) {
    const [view] = await messageViews([row], member.fromSeq)
    sendTo(member.userId, { type, message: view })
  }
}

/** Sends a plain event to every current member, plus any extra users (e.g. someone just removed). */
async function notifyMembers(conversationId: number, event: Record<string, unknown>, extraUserIds: number[] = []) {
  const ids = new Set([...(await currentMemberIds(conversationId)).map((m) => m.userId), ...extraUserIds])
  for (const userId of ids) sendTo(userId, event)
}

/** Inserts the membership, visible from the conversation's next message on. */
async function addMember(conversationId: number, userId: number, lastSeq: number) {
  await db
    .insert(conversationMembers)
    .values({ conversationId, userId, fromSeq: lastSeq + 1, lastReadSeq: lastSeq })
}

async function findMessageByClientId(conversationId: number, senderId: number, clientId: string) {
  const [row] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.senderId, senderId),
        eq(messages.clientId, clientId),
      ),
    )
    .limit(1)
  return row ?? null
}

/** A message the caller wrote, in a conversation they still belong to. */
async function ownMessage(req: Request) {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Message not found')
  const [msg] = await db.select().from(messages).where(eq(messages.id, id)).limit(1)
  if (!msg) throw notFound('Message not found')
  const { member } = await requireMembership(msg.conversationId, me.id)
  if (msg.seq < member.fromSeq) throw notFound('Message not found')
  if (msg.senderId !== me.id) throw forbidden('You can only change your own messages')
  return { me, msg, fromSeq: member.fromSeq }
}

function openPrivatePair(a: number, b: number): string {
  return [a, b].sort((x, y) => x - y).join(':')
}

// ---------------------------------------------------------------- conversations

chatRouter.post('/conversations', async (req, res) => {
  const me = currentUser(req)
  const body: Record<string, any> = req.body ?? {}
  if (!Array.isArray(body['emails']) || body['emails'].length === 0) {
    throw badRequest('emails must be a non-empty list')
  }
  const rawEmails: unknown[] = body['emails']
  const emails: string[] = [...new Set(rawEmails.map((e) => parseEmail(e)))]
  if (emails.includes(me.email)) throw badRequest('You cannot add yourself')

  let title: string | null = null
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== 'string') throw badRequest('title must be a string')
    const trimmed = body.title.trim()
    if (trimmed.length > 0) {
      if (charLength(trimmed) > 100) throw badRequest('title must be 1 to 100 characters')
      title = trimmed
    }
  }
  if (title === null && emails.length > 1) throw badRequest('A group needs a title')

  // Unknown and unreachable people get the same answer, so emails cannot be probed.
  const people = await db.select().from(users).where(inArray(users.email, emails))
  if (people.length !== emails.length || people.some((p) => !canReach(me, p))) {
    throw forbidden('You cannot reach one of these people')
  }

  if (title === null) {
    const other = people[0]!
    const pairKey = openPrivatePair(me.id, other.id)
    const [created] = await db
      .insert(conversations)
      .values({ kind: 'private', pairKey, title: null, ownerId: null, lastActivityAt: Date.now() })
      .onConflictDoNothing({ target: conversations.pairKey })
      .returning()

    if (created) {
      await addMember(created.id, me.id, 0)
      await addMember(created.id, other.id, 0)
      await notifyMembers(created.id, { type: 'conversation-created', conversationId: created.id })
      res.status(201).json({ conversation: await conversationView(created.id, me.id) })
      return
    }

    // One private conversation per pair: reuse it, and let back anyone who had left.
    const [existing] = await db.select().from(conversations).where(eq(conversations.pairKey, pairKey)).limit(1)
    const memberRows = await currentMemberIds(existing!.id)
    for (const u of [me, other]) {
      if (!memberRows.some((m) => m.userId === u.id)) await addMember(existing!.id, u.id, existing!.lastSeq)
    }
    res.json({ conversation: await conversationView(existing!.id, me.id) })
    return
  }

  const [created] = await db
    .insert(conversations)
    .values({ kind: 'group', title, ownerId: me.id, lastActivityAt: Date.now() })
    .returning()
  await addMember(created!.id, me.id, 0)
  for (const p of people) await addMember(created!.id, p.id, 0)
  await notifyMembers(created!.id, { type: 'conversation-created', conversationId: created!.id })
  res.status(201).json({ conversation: await conversationView(created!.id, me.id) })
})

chatRouter.get('/conversations', async (req, res) => {
  const me = currentUser(req)
  const rows = await db
    .select({ conversationId: conversationMembers.conversationId })
    .from(conversationMembers)
    .where(eq(conversationMembers.userId, me.id))
  const views = await Promise.all(rows.map((r) => conversationView(r.conversationId, me.id)))
  views.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || b.id - a.id)
  res.json({ conversations: views })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Conversation not found')
  const { member } = await requireMembership(id, me.id)

  const conditions = [eq(messages.conversationId, id), gte(messages.seq, member.fromSeq)]
  if (req.query['before'] !== undefined) {
    conditions.push(lt(messages.seq, parseSeq(req.query['before'], 'before')))
  }
  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  rows.reverse()
  res.json({ messages: await messageViews(rows, member.fromSeq) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Conversation not found')
  const { member } = await requireMembership(id, me.id)

  const body = req.body ?? {}
  const text = parseBody(body.body)
  const clientId = parseClientId(body.clientId)

  let replyToId: number | null = null
  if (body.replyTo !== undefined && body.replyTo !== null) {
    const target = parseId(String(body.replyTo))
    if (target === null) throw badRequest('replyTo must be a message id')
    const [found] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, target),
          eq(messages.conversationId, id),
          gte(messages.seq, member.fromSeq),
        ),
      )
      .limit(1)
    if (!found) throw badRequest('replyTo is not a message in this conversation')
    replyToId = found.id
  }

  // Same clientId again after a lost connection: return the message already stored.
  const existing = await findMessageByClientId(id, me.id, clientId)
  if (existing) {
    const [view] = await messageViews([existing], member.fromSeq)
    res.status(200).json({ message: view })
    return
  }

  let row: MessageRow
  try {
    row = await db.transaction(async (tx) => {
      const [bumped] = await tx
        .update(conversations)
        .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: Date.now() })
        .where(eq(conversations.id, id))
        .returning({ seq: conversations.lastSeq })
      const [inserted] = await tx
        .insert(messages)
        .values({
          conversationId: id,
          seq: bumped!.seq,
          senderId: me.id,
          clientId,
          body: filterWords(text),
          replyToId,
          createdAt: Date.now(),
        })
        .returning()
      return inserted!
    })
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    const raced = await findMessageByClientId(id, me.id, clientId)
    if (!raced) throw err
    const [view] = await messageViews([raced], member.fromSeq)
    res.status(200).json({ message: view })
    return
  }

  await broadcastMessage('message', row)
  const [view] = await messageViews([row], member.fromSeq)
  res.status(201).json({ message: view })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Conversation not found')
  const { conversation, member } = await requireMembership(id, me.id)

  const seq = Math.min(parseSeq(req.body?.seq), conversation.lastSeq)
  if (seq > member.lastReadSeq) {
    await db
      .update(conversationMembers)
      .set({ lastReadSeq: seq })
      .where(and(eq(conversationMembers.conversationId, id), eq(conversationMembers.userId, me.id)))
  }
  res.json({ conversation: await conversationView(id, me.id) })
})

// ---------------------------------------------------------------- members

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Conversation not found')
  const { conversation } = await requireMembership(id, me.id)

  if (conversation.kind !== 'group') throw badRequest('Only group conversations take new members')
  if (conversation.ownerId !== me.id) throw forbidden('Only the owner adds people')

  const email = parseEmail(req.body?.email)
  const [target] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!target || !canReach(me, target)) throw forbidden('You cannot reach this person')

  const members = await currentMemberIds(id)
  if (members.some((m) => m.userId === target.id)) throw conflict('Already a member')

  const [fresh] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1)
  await addMember(id, target.id, fresh!.lastSeq)
  const member = { userId: target.id, name: target.name }
  await notifyMembers(id, { type: 'member-added', conversationId: id, member })
  res.status(201).json({ member })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = currentUser(req)
  const id = parseId(req.params['id'])
  if (id === null) throw notFound('Conversation not found')
  const { conversation } = await requireMembership(id, me.id)
  const targetId = parseId(req.params['userId'])
  if (targetId === null) throw notFound('Not a member')

  if (targetId === me.id) {
    // Leaving. Everybody may leave; if the owner leaves, the longest-standing member takes over.
    await db
      .delete(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, id), eq(conversationMembers.userId, me.id)))
    if (conversation.kind === 'group' && conversation.ownerId === me.id) {
      const [next] = await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .where(eq(conversationMembers.conversationId, id))
        .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))
        .limit(1)
      await db
        .update(conversations)
        .set({ ownerId: next?.userId ?? null })
        .where(eq(conversations.id, id))
    }
    await notifyMembers(id, { type: 'member-removed', conversationId: id, userId: me.id }, [me.id])
    res.json({ ok: true })
    return
  }

  if (conversation.kind !== 'group') throw forbidden('Only the owner removes people')
  if (conversation.ownerId !== me.id) throw forbidden('Only the owner removes people')
  const target = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, id), eq(conversationMembers.userId, targetId)))
    .limit(1)
  if (target.length === 0) throw notFound('Not a member')

  await db
    .delete(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, id), eq(conversationMembers.userId, targetId)))
  await notifyMembers(id, { type: 'member-removed', conversationId: id, userId: targetId }, [targetId])
  res.json({ ok: true })
})

// ---------------------------------------------------------------- messages

chatRouter.patch('/messages/:id', async (req, res) => {
  const { msg, fromSeq } = await ownMessage(req)
  if (msg.deletedAt !== null) throw conflict('Message was deleted')
  const text = parseBody(req.body?.body)

  const [updated] = await db
    .update(messages)
    .set({ body: filterWords(text), editedAt: Date.now() })
    .where(eq(messages.id, msg.id))
    .returning()
  await broadcastMessage('message-changed', updated!)
  const [view] = await messageViews([updated!], fromSeq)
  res.json({ message: view })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const { msg, fromSeq } = await ownMessage(req)
  if (msg.deletedAt !== null) {
    const [view] = await messageViews([msg], fromSeq)
    res.json({ message: view })
    return
  }

  const [updated] = await db
    .update(messages)
    .set({ body: '', deletedAt: Date.now() })
    .where(eq(messages.id, msg.id))
    .returning()
  await broadcastMessage('message-changed', updated!)
  const [view] = await messageViews([updated!], fromSeq)
  res.json({ message: view })
})

// ---------------------------------------------------------------- events

chatRouter.get('/events', (req, res) => {
  const me = currentUser(req)
  res.status(200)
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  })
  res.flushHeaders()
  res.write(': connected\n\n')

  const unsubscribe = subscribe({ userId: me.id, sessionId: req.sessionId!, res })
  req.on('close', unsubscribe)
})
