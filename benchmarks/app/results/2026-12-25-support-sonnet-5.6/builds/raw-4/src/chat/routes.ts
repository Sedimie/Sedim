import { randomUUID } from 'node:crypto'
import { and, desc, eq, gt, inArray, lt, max } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { requireSession, type User } from '../auth/sessions'
import { db, exclusive } from '../db/index'
import { conversations, members, messages, users } from '../db/schema'
import { body, HttpError, length, normalizeEmail } from '../http'
import { isTeam } from '../team'
import { openStream } from './events'
import { redactCards } from './redact'
import { describe, membership, present, publish } from './store'

export const chat = Router()

chat.use(async (req, res, next) => {
  const { user, session } = await requireSession(req)
  res.locals['user'] = user
  res.locals['sessionId'] = session.id
  // These routes have no CSRF token. Requiring JSON means another site cannot
  // make a browser send them without a CORS preflight, which we never grant.
  if ((req.method === 'POST' || req.method === 'PATCH') && !req.is('application/json')) {
    throw new HttpError(415, 'Send the body as application/json')
  }
  next()
})

const me = (res: Response) => res.locals['user'] as User
const param = (req: Request, name: string) => String(req.params[name])

// Strictly increasing, so "latest activity first" has no ties.
const [latest] = await db.select({ at: max(conversations.activityAt) }).from(conversations)
let lastActivity = latest?.at ?? 0
const nextActivity = () => (lastActivity = Math.max(Date.now(), lastActivity + 1))

/** A guest may only reach team members. Checked before any lookup, so it reveals no accounts. */
function inviteeEmail(inviter: User, value: unknown): string {
  const email = normalizeEmail(value)
  if (!email) throw new HttpError(400, 'A valid email is required')
  if (!isTeam(inviter.email) && !isTeam(email)) throw new HttpError(403, 'Guests can only chat with team members')
  return email
}

chat.post('/conversations', async (req, res) => {
  const input = body(req)
  const user = me(res)
  const list = input['emails']
  if (!Array.isArray(list) || !list.length || list.length > 100) throw new HttpError(400, 'emails must list 1 to 100 addresses')
  const emails = [...new Set(list.map((value) => inviteeEmail(user, value)))].filter((email) => email !== user.email)
  if (!emails.length) throw new HttpError(400, 'Name someone other than yourself')
  const title = typeof input['title'] === 'string' ? input['title'].trim() : ''
  if (length(title) > 100) throw new HttpError(400, 'Title must have at most 100 characters')
  const direct = emails.length === 1 && !title
  if (!direct && !title) throw new HttpError(400, 'A group needs a title')

  const { status, conversation } = await exclusive(async () => {
    const others = await db.select().from(users).where(inArray(users.email, emails))
    if (others.length !== emails.length) throw new HttpError(404, 'No account with that email')
    const directKey = direct ? [user.id, others[0]!.id].sort().join(':') : null
    let status = 200
    let [row] = directKey ? await db.select().from(conversations).where(eq(conversations.directKey, directKey)) : []
    if (!row) {
      status = 201
      const created = {
        id: randomUUID(), title: direct ? null : title, ownerId: direct ? null : user.id,
        directKey, lastSeq: 0, activityAt: nextActivity(),
      }
      await db.batch([
        db.insert(conversations).values(created),
        db.insert(members).values([user, ...others].map((u) => ({ conversationId: created.id, userId: u.id, joinedSeq: 0, readSeq: 0 }))),
      ])
      row = created
    }
    const { member } = await membership(row.id, user.id)
    return { status, conversation: await describe(row, member) }
  })
  res.status(status).json({ conversation })
})

chat.get('/conversations', async (_req, res) => {
  const rows = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(eq(members.userId, me(res).id))
    .orderBy(desc(conversations.activityAt))
  const list = []
  for (const { conversation, member } of rows) list.push(await describe(conversation, member))
  res.json({ conversations: list })
})

chat.get('/conversations/:id/messages', async (req, res) => {
  const { member, conversation } = await membership(param(req, 'id'), me(res).id)
  const raw = req.query['before']
  if (raw !== undefined && !(typeof raw === 'string' && /^\d{1,15}$/.test(raw))) throw new HttpError(400, 'before must be a number')
  const rows = await db.select().from(messages)
    .where(and(
      eq(messages.conversationId, conversation.id),
      gt(messages.seq, member.joinedSeq),
      raw === undefined ? undefined : lt(messages.seq, Number(raw)),
    ))
    .orderBy(desc(messages.seq)).limit(50)
  res.json({ messages: await present(rows.reverse(), member) })
})

/** Validates the text and removes card numbers. Every stored body passes through here. */
function cleanBody(value: unknown): string {
  if (typeof value !== 'string' || !value || length(value) > 1000) {
    throw new HttpError(400, 'A message has 1 to 1000 characters')
  }
  return redactCards(value)
}

chat.post('/conversations/:id/messages', async (req, res) => {
  const input = body(req)
  const user = me(res)
  const text = cleanBody(input['body'])
  const clientId = input['clientId']
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  const replyTo = input['replyTo'] ?? null
  if (replyTo !== null && typeof replyTo !== 'string') throw new HttpError(400, 'replyTo must be a message id')

  const { status, message } = await exclusive(async () => {
    const { conversation, member } = await membership(param(req, 'id'), user.id)
    const [sent] = await db.select().from(messages).where(and(
      eq(messages.conversationId, conversation.id), eq(messages.senderId, user.id), eq(messages.clientId, clientId),
    ))
    // A retry after a lost connection: same message, no second event.
    if (sent) {
      if (sent.seq <= member.joinedSeq) throw new HttpError(409, 'Already sent')
      return { status: 200, message: (await present([sent], member))[0]! }
    }

    if (replyTo !== null) {
      const [target] = await db.select().from(messages).where(and(
        eq(messages.id, replyTo), eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedSeq),
      ))
      if (!target) throw new HttpError(400, 'You can only reply to a message of this conversation')
    }
    const row = {
      id: randomUUID(), conversationId: conversation.id, seq: conversation.lastSeq + 1, senderId: user.id,
      clientId, body: text, replyToId: replyTo, createdAt: Date.now(), editedAt: null, deletedAt: null,
    }
    await db.batch([
      db.insert(messages).values(row),
      db.update(conversations).set({ lastSeq: row.seq, activityAt: nextActivity() }).where(eq(conversations.id, conversation.id)),
    ])
    await publish('message', row)
    return { status: 201, message: (await present([row], member))[0]! }
  })
  res.status(status).json({ message })
})

chat.post('/conversations/:id/read', async (req, res) => {
  const seq = body(req)['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) throw new HttpError(400, 'seq must be a number')
  await exclusive(async () => {
    const { conversation, member } = await membership(param(req, 'id'), me(res).id)
    await db.update(members)
      .set({ readSeq: Math.max(member.readSeq, Math.min(seq, conversation.lastSeq)) })
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, member.userId)))
  })
  res.json({})
})

chat.post('/conversations/:id/members', async (req, res) => {
  const user = me(res)
  await exclusive(async () => {
    const { conversation } = await membership(param(req, 'id'), user.id)
    if (conversation.directKey) throw new HttpError(400, 'People cannot be added to a one-to-one chat')
    if (conversation.ownerId !== user.id) throw new HttpError(403, 'Only the owner adds people')
    const email = inviteeEmail(user, body(req)['email'])
    const [other] = await db.select().from(users).where(eq(users.email, email))
    if (!other) throw new HttpError(404, 'No account with that email')
    // Someone already in the group keeps their history.
    await db.insert(members)
      .values({ conversationId: conversation.id, userId: other.id, joinedSeq: conversation.lastSeq, readSeq: conversation.lastSeq })
      .onConflictDoNothing()
  })
  res.json({})
})

chat.delete('/conversations/:id/members/:userId', async (req, res) => {
  const user = me(res)
  const target = param(req, 'userId')
  await exclusive(async () => {
    const { conversation } = await membership(param(req, 'id'), user.id)
    if (conversation.directKey) throw new HttpError(400, 'A one-to-one chat cannot be left')
    if (target !== user.id && conversation.ownerId !== user.id) throw new HttpError(403, 'Only the owner removes people')
    const gone = await db.delete(members)
      .where(and(eq(members.conversationId, conversation.id), eq(members.userId, target))).returning()
    if (!gone.length) throw new HttpError(404, 'Not a member')
  })
  res.json({})
})

/** The user's own message, in a conversation they are still in and can see it in. */
async function ownMessage(id: string, userId: string) {
  const [row] = await db.select({ message: messages, member: members }).from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(and(eq(messages.id, id), gt(messages.seq, members.joinedSeq)))
  if (!row) throw new HttpError(404, 'No such message')
  if (row.message.senderId !== userId) throw new HttpError(403, 'You can only change your own messages')
  return row
}

chat.patch('/messages/:id', async (req, res) => {
  const text = cleanBody(body(req)['body'])
  const message = await exclusive(async () => {
    const { message, member } = await ownMessage(param(req, 'id'), me(res).id)
    if (message.deletedAt !== null) throw new HttpError(409, 'The message was deleted')
    const changed = { ...message, body: text, editedAt: Date.now() }
    await db.update(messages).set({ body: changed.body, editedAt: changed.editedAt }).where(eq(messages.id, message.id))
    await publish('message-changed', changed)
    return (await present([changed], member))[0]!
  })
  res.json({ message })
})

chat.delete('/messages/:id', async (req, res) => {
  const message = await exclusive(async () => {
    const { message, member } = await ownMessage(param(req, 'id'), me(res).id)
    if (message.deletedAt !== null) return (await present([message], member))[0]!
    const changed = { ...message, body: '', deletedAt: Date.now() }
    await db.update(messages).set({ body: '', deletedAt: changed.deletedAt }).where(eq(messages.id, message.id))
    await publish('message-changed', changed)
    return (await present([changed], member))[0]!
  })
  res.json({ message })
})

chat.get('/events', async (req, res) => {
  // Checked again inside the queue, so a session revoked meanwhile gets no stream.
  await exclusive(async () => {
    const { user, session } = await requireSession(req)
    openStream(user.id, session.id, res)
  })
})
