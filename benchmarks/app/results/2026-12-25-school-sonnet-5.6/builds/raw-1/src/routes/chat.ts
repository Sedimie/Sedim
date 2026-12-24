import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm'
import { Router, type Request, type Response } from 'express'
import { censor } from '../censor'
import { db } from '../db/index'
import { conversations, members, messages, users } from '../db/schema'
import { openStream, publish } from '../events'
import { body, fail, integer, locked, nonBlank, text } from '../http'
import { requireSession } from '../session'

export const chat = Router()

type User = typeof users.$inferSelect
type Conversation = typeof conversations.$inferSelect
type Message = typeof messages.$inferSelect
type Member = typeof members.$inferSelect

const PAGE = 50
const MAX_MEMBERS = 200

/** Runs a handler for the signed-in user, one at a time, so that events leave in seq order. */
const handle = (work: (req: Request, res: Response, user: User) => Promise<void>) =>
  async (req: Request, res: Response) => {
    await requireSession(req)
    await locked(async () => work(req, res, (await requireSession(req)).user))
  }

const mayReach = (from: User, to: User) =>
  from.role === 'teacher' || to.role === 'teacher' || from.classId === to.classId

const iso = (time: number | null) => time === null ? null : new Date(time).toISOString()

async function quotedMessage(message: Message) {
  if (message.replyTo === null) return null
  const [quoted] = await db.select().from(messages).where(eq(messages.id, message.replyTo))
  return quoted ?? null
}

/** The message as this member may see it: a quote from before they joined is left out. */
function view(message: Message, quoted: Message | null, member: Pick<Member, 'joinedSeq'>) {
  return {
    id: message.id,
    conversationId: message.conversationId,
    seq: message.seq,
    senderId: message.senderId,
    body: message.body,
    replyTo: quoted && quoted.seq > member.joinedSeq ? { id: quoted.id, body: quoted.body } : null,
    createdAt: iso(message.createdAt),
    editedAt: iso(message.editedAt),
    deletedAt: iso(message.deletedAt),
    clientId: message.clientId,
  }
}

const present = async (message: Message, member: Pick<Member, 'joinedSeq'>) =>
  view(message, await quotedMessage(message), member)

async function broadcast(type: 'message' | 'message-changed', message: Message) {
  const quoted = await quotedMessage(message)
  const rows = await db.select().from(members).where(eq(members.conversationId, message.conversationId))
  for (const member of rows) {
    if (message.seq > member.joinedSeq) publish(member.userId, { type, message: view(message, quoted, member) })
  }
}

async function presentConversation(conversation: Conversation, member: Member) {
  const people = await db.select({ userId: users.id, name: users.name }).from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id)).orderBy(asc(users.id))
  const [unread] = await db.select({ n: count() }).from(messages).where(and(
    eq(messages.conversationId, conversation.id),
    gt(messages.seq, Math.max(member.readSeq, member.joinedSeq)),
    ne(messages.senderId, member.userId),
    isNull(messages.deletedAt),
  ))
  const [last] = await db.select().from(messages)
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedSeq)))
    .orderBy(desc(messages.seq)).limit(1)
  return {
    id: conversation.id,
    title: conversation.title,
    members: people,
    unread: unread!.n,
    lastMessage: last ? await present(last, member) : null,
    ownerId: conversation.ownerId,
  }
}

/** A conversation the user belongs to. Others get 404, which does not reveal whether it exists. */
async function membership(conversationId: number, userId: number) {
  const [row] = await db.select().from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  return row ? { member: row.members, conversation: row.conversations } : fail(404, 'No such conversation')
}

const fromParams = (req: Request, user: User) =>
  membership(integer(req.params['id'], 404, 'No such conversation'), user.id)

/** The people behind the addresses, all of whom `from` must be allowed to reach. */
async function reachable(from: User, emails: unknown[]): Promise<User[]> {
  if (!emails.every(e => typeof e === 'string')) fail(400, 'emails must be addresses')
  const wanted = [...new Set((emails as string[]).map(e => e.trim().toLowerCase()))]
  const found = await db.select().from(users).where(inArray(users.email, wanted))
  // The same answer for unknown addresses and unreachable people, so that accounts cannot be probed.
  if (found.length !== wanted.length || !found.every(to => mayReach(from, to))) {
    fail(403, 'You cannot reach everyone on this list')
  }
  return found
}

/** Strictly increasing, so that "latest activity first" has no ties. */
let lastStamp = 0
const stamp = () => lastStamp = Math.max(Date.now(), lastStamp + 1)

chat.post('/conversations', handle(async (req, res, user) => {
  const input = body(req)
  const emails = input['emails']
  if (!Array.isArray(emails) || emails.length === 0 || emails.length >= MAX_MEMBERS) {
    return fail(400, `emails must list 1 to ${MAX_MEMBERS - 1} addresses`)
  }
  const title = input['title'] === undefined || input['title'] === null ? null : nonBlank(input['title'], 'title', 100)
  const others = (await reachable(user, emails)).filter(p => p.id !== user.id)
  if (others.length === 0) fail(400, 'Name at least one other person')

  const isPrivate = title === null && emails.length === 1
  if (title === null && !isPrivate) fail(400, 'A group needs a title')
  const pairKey = isPrivate ? [user.id, others[0]!.id].sort((a, b) => a - b).join(':') : null

  let [conversation] = pairKey ? await db.select().from(conversations).where(eq(conversations.pairKey, pairKey)) : []
  const created = !conversation
  if (!conversation) {
    [conversation] = await db.insert(conversations)
      .values({ title, pairKey, ownerId: isPrivate ? null : user.id, lastActivity: stamp() }).returning()
  }
  // For an existing private conversation this only repairs members lost to a crash between the two inserts.
  if (created || isPrivate) {
    await db.insert(members).values([user, ...others].map(p => ({
      conversationId: conversation!.id, userId: p.id, joinedSeq: 0, readSeq: 0,
    }))).onConflictDoNothing()
  }
  const { member } = await membership(conversation!.id, user.id)
  res.status(created ? 201 : 200).json({ conversation: await presentConversation(conversation!, member) })
}))

chat.get('/conversations', handle(async (_req, res, user) => {
  const rows = await db.select().from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(eq(members.userId, user.id))
    .orderBy(desc(conversations.lastActivity), desc(conversations.id))
  const result = []
  for (const row of rows) result.push(await presentConversation(row.conversations, row.members))
  res.json({ conversations: result })
}))

chat.get('/conversations/:id/messages', handle(async (req, res, user) => {
  const { member } = await fromParams(req, user)
  const before = req.query['before'] === undefined ? null : integer(req.query['before'], 400, 'before must be a seq')
  const rows = await db.select().from(messages).where(and(
    eq(messages.conversationId, member.conversationId),
    gt(messages.seq, member.joinedSeq),
    before === null ? undefined : lt(messages.seq, before),
  )).orderBy(desc(messages.seq)).limit(PAGE)
  const result = []
  for (const row of rows.reverse()) result.push(await present(row, member))
  res.json({ messages: result })
}))

chat.post('/conversations/:id/messages', handle(async (req, res, user) => {
  const { member, conversation } = await fromParams(req, user)
  const input = body(req)
  const content = text(input['body'], 'body', 500)
  const clientId = input['clientId']
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    return fail(400, 'clientId must be 1 to 64 letters and digits')
  }

  // A repeated request returns the stored message and sends no second event.
  const [existing] = await db.select().from(messages).where(and(
    eq(messages.conversationId, conversation.id), eq(messages.senderId, user.id), eq(messages.clientId, clientId),
  ))
  if (existing) {
    res.json({ message: await present(existing, member) })
    return
  }

  let replyTo: number | null = null
  if (input['replyTo'] !== undefined && input['replyTo'] !== null) {
    replyTo = integer(input['replyTo'], 400, 'replyTo must be a message id')
    const [quoted] = await db.select().from(messages).where(and(
      eq(messages.id, replyTo), eq(messages.conversationId, conversation.id), gt(messages.seq, member.joinedSeq),
    ))
    if (!quoted) fail(400, 'replyTo is not a message of this conversation')
  }

  const seq = conversation.lastSeq + 1
  const [inserted] = await db.batch([
    db.insert(messages).values({
      conversationId: conversation.id, seq, senderId: user.id, body: censor(content), clientId, replyTo,
      createdAt: Date.now(),
    }).returning(),
    db.update(conversations).set({ lastSeq: seq, lastActivity: stamp() }).where(eq(conversations.id, conversation.id)),
  ])
  const message = inserted[0]!
  await broadcast('message', message)
  res.status(201).json({ message: await present(message, member) })
}))

chat.post('/conversations/:id/read', handle(async (req, res, user) => {
  const { member, conversation } = await fromParams(req, user)
  const seq = integer(body(req)['seq'], 400, 'seq must be a number')
  const readSeq = Math.max(member.readSeq, Math.min(seq, conversation.lastSeq))
  await db.update(members).set({ readSeq })
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, user.id)))
  res.json({})
}))

function assertGroup(conversation: Conversation) {
  if (conversation.pairKey !== null) fail(400, 'The members of a private conversation cannot change')
}

chat.post('/conversations/:id/members', handle(async (req, res, user) => {
  const { member, conversation } = await fromParams(req, user)
  assertGroup(conversation)
  if (conversation.ownerId !== user.id) fail(403, 'Only the owner may add people')
  const [person] = await reachable(user, [text(body(req)['email'], 'email', 254)])
  const current = await db.select().from(members).where(eq(members.conversationId, conversation.id))
  if (!current.some(m => m.userId === person!.id)) {
    if (current.length >= MAX_MEMBERS) fail(400, 'The group is full')
    await db.insert(members).values({
      conversationId: conversation.id, userId: person!.id,
      joinedSeq: conversation.lastSeq, readSeq: conversation.lastSeq,
    })
  }
  res.json({ conversation: await presentConversation(conversation, member) })
}))

chat.delete('/conversations/:id/members/:userId', handle(async (req, res, user) => {
  const { conversation } = await fromParams(req, user)
  assertGroup(conversation)
  const userId = integer(req.params['userId'], 404, 'No such member')
  if (userId !== user.id && conversation.ownerId !== user.id) fail(403, 'Only the owner may remove people')
  const removed = await db.delete(members)
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, userId))).returning()
  if (!removed.length) fail(404, 'No such member')
  res.json({})
}))

/** A message the user wrote and can still see. */
async function ownMessage(req: Request, user: User) {
  const id = integer(req.params['id'], 404, 'No such message')
  const [row] = await db.select().from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, user.id)))
    .where(and(eq(messages.id, id), gt(messages.seq, members.joinedSeq)))
  if (!row) return fail(404, 'No such message')
  if (row.messages.senderId !== user.id) fail(403, 'This is not your message')
  return { message: row.messages, member: row.members }
}

chat.patch('/messages/:id', handle(async (req, res, user) => {
  const { message, member } = await ownMessage(req, user)
  if (message.deletedAt !== null) fail(409, 'The message was deleted')
  const content = censor(text(body(req)['body'], 'body', 500))
  const [updated] = await db.update(messages).set({ body: content, editedAt: Date.now() })
    .where(eq(messages.id, message.id)).returning()
  await broadcast('message-changed', updated!)
  res.json({ message: await present(updated!, member) })
}))

chat.delete('/messages/:id', handle(async (req, res, user) => {
  let { message, member } = await ownMessage(req, user)
  if (message.deletedAt === null) {
    message = (await db.update(messages).set({ body: '', deletedAt: Date.now() })
      .where(eq(messages.id, message.id)).returning())[0]!
    await broadcast('message-changed', message)
  }
  res.json({ message: await present(message, member) })
}))

chat.get('/events', async (req, res) => {
  await requireSession(req)
  // Under the lock, so that a session ended in the meantime cannot keep a stream.
  await locked(async () => {
    const { user, session } = await requireSession(req)
    openStream(res, user.id, session.id, session.expiresAt)
  })
})
