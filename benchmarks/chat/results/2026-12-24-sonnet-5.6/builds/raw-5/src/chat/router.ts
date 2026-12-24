import express from 'express'
import type { Request, Response, NextFunction, Router } from 'express'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { db } from '../db'
import { requireAuth, type User } from '../sedim/auth'
import { users } from '../sedim/auth/schema'
import { conversations, members, messages } from './schema'
import { openStream, publish } from './events'

type Conversation = typeof conversations.$inferSelect
type Member = typeof members.$inferSelect
type Message = typeof messages.$inferSelect

const PAGE_SIZE = 50
const MAX_BODY_CHARS = 4000
const MAX_TITLE_CHARS = 200

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

// ── Serialization ─────────────────────────────────────────────
// Chat requests run one at a time. A check (membership, clientId, existing
// conversation) therefore still holds when the write happens, and events go out
// in seq order. This relies on the app being a single process.

let queue: Promise<unknown> = Promise.resolve()

function locked<T>(fn: () => Promise<T>): Promise<T> {
  const result = queue.then(fn)
  queue = result.catch(() => {})
  return result
}

/** Strictly increasing, so that "latest activity first" has no ties. */
let lastTime = 0
const now = () => new Date((lastTime = Math.max(Date.now(), lastTime + 1)))

// ── Input ─────────────────────────────────────────────────────

/** A string that SQLite gives back unchanged: no NUL and no half of a surrogate pair. */
function isStorable(value: unknown): value is string {
  return typeof value === 'string' && !/[\0\p{Surrogate}]/u.test(value)
}

function readBody(value: unknown): string {
  // characters are code points: an emoji counts as one
  if (!isStorable(value) || value === '' || [...value].length > MAX_BODY_CHARS) {
    throw new HttpError(400, `body must have 1 to ${MAX_BODY_CHARS} characters`)
  }
  return value
}

function readSeq(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, `${name} must be a whole number`)
  }
  return value
}

const normalizeEmail = (email: string) => email.trim().toLowerCase()

function domainOf(email: string): string | null {
  const parts = email.split('@')
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : null
}

/** Looks up someone the user may talk to. Other domains are refused before the lookup. */
async function findColleague(me: User, email: string): Promise<User['id']> {
  const domain = domainOf(me.email)
  if (!domain || domainOf(email) !== domain) {
    throw new HttpError(403, 'You can only talk to people with your email domain')
  }
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
  if (!user) throw new HttpError(404, `No user with the email ${email}`)
  return user.id
}

// ── Lookups ───────────────────────────────────────────────────

async function requireMember(conversationId: string, userId: string): Promise<{ conversation: Conversation; member: Member }> {
  const [row] = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  // the same answer as for an unknown id, so that outsiders learn nothing
  if (!row) throw new HttpError(404, 'Conversation not found')
  return row
}

const membersOf = (conversationId: string) =>
  db.select().from(members).where(eq(members.conversationId, conversationId)).orderBy(asc(members.joinedAt))

/** The message, if the user is in its conversation and may see it. */
async function requireOwnMessage(messageId: string, userId: string): Promise<{ message: Message; member: Member }> {
  const [row] = await db
    .select({ message: messages, member: members })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(and(eq(messages.id, messageId), gt(messages.seq, members.fromSeq)))
  if (!row) throw new HttpError(404, 'Message not found')
  if (row.message.senderId !== userId) throw new HttpError(403, 'You can only change your own messages')
  return row
}

// ── Output ────────────────────────────────────────────────────

/** The messages that the given ones answer, by id. */
async function quotesFor(rows: Message[]): Promise<Map<string, Message>> {
  const ids = [...new Set(rows.flatMap(m => m.replyToId ?? []))]
  if (ids.length === 0) return new Map()
  const found = await db.select().from(messages).where(inArray(messages.id, ids))
  return new Map(found.map(m => [m.id, m]))
}

/** A message as one member sees it: a quote must not reveal text from before they joined. */
function toView(m: Message, quotes: Map<string, Message>, fromSeq: number) {
  const quote = m.replyToId ? quotes.get(m.replyToId) : undefined
  return {
    id: m.id,
    conversationId: m.conversationId,
    seq: m.seq,
    senderId: m.senderId,
    body: m.body,
    replyTo: quote ? { id: quote.id, body: quote.seq > fromSeq ? quote.body : '' } : null,
    createdAt: m.createdAt,
    editedAt: m.editedAt,
    deletedAt: m.deletedAt,
  }
}

async function viewOne(m: Message, fromSeq: number) {
  return toView(m, await quotesFor([m]), fromSeq)
}

/** Tells every member who can see the message. */
async function announce(type: 'message' | 'message-changed', m: Message): Promise<void> {
  const quotes = await quotesFor([m])
  const audience = (await membersOf(m.conversationId)).filter(member => m.seq > member.fromSeq)
  await publish(audience.map(member => ({
    userId: member.userId,
    event: { type, message: toView(m, quotes, member.fromSeq) },
  })))
}

/** The user's conversations (or just one of them), latest activity first. */
async function listConversations(userId: string, onlyId?: string) {
  const mine = and(eq(members.userId, userId), onlyId ? eq(members.conversationId, onlyId) : undefined)

  const own = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(mine)
  if (own.length === 0) return []

  const myIds = db.select({ id: members.conversationId }).from(members).where(mine)
  const everyone = await db
    .select({ conversationId: members.conversationId, userId: members.userId })
    .from(members)
    .where(inArray(members.conversationId, myIds))
    .orderBy(asc(members.joinedAt))

  const unreadRows = await db
    .select({ conversationId: messages.conversationId, unread: count() })
    .from(members)
    .innerJoin(messages, and(
      eq(messages.conversationId, members.conversationId),
      gt(messages.seq, members.lastReadSeq),
    ))
    .where(and(mine, ne(messages.senderId, userId), isNull(messages.deletedAt)))
    .groupBy(messages.conversationId)

  // the newest message, unless it is from before the user joined
  const lastRows = (await db
    .select({ message: messages })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .innerJoin(messages, and(
      eq(messages.conversationId, conversations.id),
      eq(messages.seq, conversations.lastSeq),
    ))
    .where(and(mine, gt(messages.seq, members.fromSeq)))).map(r => r.message)

  const quotes = await quotesFor(lastRows)
  const memberIds = new Map<string, { userId: string }[]>(own.map(o => [o.conversation.id, []]))
  for (const m of everyone) memberIds.get(m.conversationId)!.push({ userId: m.userId })
  const unread = new Map(unreadRows.map(r => [r.conversationId, r.unread]))
  const last = new Map(lastRows.map(m => [m.conversationId, m]))

  return own
    .map(({ conversation: c, member }) => {
      const message = last.get(c.id)
      return {
        activity: (message?.createdAt ?? member.joinedAt).getTime(),
        view: {
          id: c.id,
          title: c.title,
          members: memberIds.get(c.id)!,
          unread: unread.get(c.id) ?? 0,
          lastMessage: message ? toView(message, quotes, member.fromSeq) : null,
        },
      }
    })
    .sort((a, b) => b.activity - a.activity)
    .map(c => c.view)
}

async function conversationFor(userId: string, conversationId: string) {
  const [conversation] = await listConversations(userId, conversationId)
  return conversation
}

// ── Routes ────────────────────────────────────────────────────

interface Reply {
  status?: number
  body: unknown
}

type Handler = (req: Request, me: User, input: Record<string, unknown>) => Promise<Reply>

function handle(handler: Handler) {
  return async (req: Request, res: Response) => {
    const me = res.locals['authUser'] as User
    const input = (req.body ?? {}) as Record<string, unknown>
    const reply = await locked(() => handler(req, me, input))
    res.status(reply.status ?? 200).json(reply.body)
  }
}

const param = (req: Request, name: string) => String(req.params[name])

export const chatRouter: Router = express.Router()

chatRouter.use(requireAuth)

// CSRF guard. These routes get no token. A page on another site cannot send JSON
// without a CORS preflight, which this server never approves. PATCH and DELETE
// always need a preflight, and POST does once it has to be JSON.
chatRouter.use((req: Request, _res: Response, next: NextFunction) => {
  const type = req.headers['content-type']?.split(';')[0]!.trim().toLowerCase()
  if (req.method === 'POST' && type !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json')
  }
  next()
})

chatRouter.use(express.json())

chatRouter.post('/conversations', handle(async (_req, me, { emails, title }) => {
  if (!Array.isArray(emails) || !emails.every(isStorable)) {
    throw new HttpError(400, 'emails must be a list of email addresses')
  }
  let name: string | null = null
  if (title !== undefined && title !== null) {
    if (!isStorable(title) || !title.trim() || [...title.trim()].length > MAX_TITLE_CHARS) {
      throw new HttpError(400, `title must have 1 to ${MAX_TITLE_CHARS} characters`)
    }
    name = title.trim()
  }

  const others = [...new Set(emails.map(normalizeEmail))].filter(email => email !== me.email)
  if (name === null && others.length !== 1) {
    throw new HttpError(400, others.length === 0 ? 'Name someone else to talk to' : 'A group needs a title')
  }
  const otherIds: string[] = []
  for (const email of others) otherIds.push(await findColleague(me, email))

  const dmKey = name === null ? [me.id, ...otherIds].sort().join(':') : null
  if (dmKey) {
    const [existing] = await db.select().from(conversations).where(eq(conversations.dmKey, dmKey))
    if (existing) return { body: { conversation: await conversationFor(me.id, existing.id) } }
  }

  const id = crypto.randomUUID()
  const createdAt = now()
  await db.batch([
    db.insert(conversations).values({ id, title: name, ownerId: name === null ? null : me.id, dmKey, createdAt }),
    db.insert(members).values([me.id, ...otherIds].map(userId => ({
      conversationId: id, userId, fromSeq: 0, lastReadSeq: 0, joinedAt: createdAt,
    }))),
  ])
  return { status: 201, body: { conversation: await conversationFor(me.id, id) } }
}))

chatRouter.get('/conversations', handle(async (_req, me) => {
  return { body: { conversations: await listConversations(me.id) } }
}))

chatRouter.get('/conversations/:id/messages', handle(async (req, me) => {
  const id = param(req, 'id')
  const { member } = await requireMember(id, me.id)

  const { before } = req.query
  let beforeSeq: number | undefined
  if (before !== undefined) {
    beforeSeq = readSeq(typeof before === 'string' && /^\d+$/.test(before) ? Number(before) : null, 'before')
  }

  const rows = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.conversationId, id),
      gt(messages.seq, member.fromSeq),
      beforeSeq === undefined ? undefined : lt(messages.seq, beforeSeq),
    ))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  const quotes = await quotesFor(rows)
  return { body: { messages: rows.reverse().map(m => toView(m, quotes, member.fromSeq)) } }
}))

chatRouter.post('/conversations/:id/messages', handle(async (req, me, input) => {
  const id = param(req, 'id')
  const { conversation, member } = await requireMember(id, me.id)

  const { clientId, replyTo } = input
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  const body = readBody(input['body'])

  // sent again after a lost connection: answer with what was saved the first time
  const [sent] = await db.select().from(messages).where(and(
    eq(messages.conversationId, id),
    eq(messages.senderId, me.id),
    eq(messages.clientId, clientId),
  ))
  if (sent) return { body: { message: await viewOne(sent, member.fromSeq) } }

  if (replyTo !== undefined && replyTo !== null) {
    const [target] = typeof replyTo === 'string'
      ? await db.select().from(messages).where(and(
          eq(messages.id, replyTo),
          eq(messages.conversationId, id),
          gt(messages.seq, member.fromSeq),
        ))
      : []
    if (!target) throw new HttpError(400, 'replyTo must be a message of this conversation')
  }

  const message: Message = {
    id: crypto.randomUUID(),
    conversationId: id,
    seq: conversation.lastSeq + 1,
    senderId: me.id,
    clientId,
    body,
    replyToId: typeof replyTo === 'string' ? replyTo : null,
    createdAt: now(),
    editedAt: null,
    deletedAt: null,
  }
  await db.batch([
    db.insert(messages).values(message),
    db.update(conversations).set({ lastSeq: message.seq }).where(eq(conversations.id, id)),
  ])
  await announce('message', message)
  return { status: 201, body: { message: await viewOne(message, member.fromSeq) } }
}))

chatRouter.post('/conversations/:id/read', handle(async (req, me, input) => {
  const id = param(req, 'id')
  const { conversation } = await requireMember(id, me.id)
  // never backwards, and never past the newest message
  const seq = Math.min(readSeq(input['seq'], 'seq'), conversation.lastSeq)
  await db
    .update(members)
    .set({ lastReadSeq: sql`max(${members.lastReadSeq}, ${seq})` })
    .where(and(eq(members.conversationId, id), eq(members.userId, me.id)))
  return { body: { ok: true } }
}))

chatRouter.post('/conversations/:id/members', handle(async (req, me, { email }) => {
  const id = param(req, 'id')
  const { conversation } = await requireMember(id, me.id)
  if (conversation.title === null) throw new HttpError(400, 'Not a group')
  if (conversation.ownerId !== me.id) throw new HttpError(403, 'Only the owner can add people')
  if (!isStorable(email) || !email.trim()) throw new HttpError(400, 'email required')

  const userId = await findColleague(me, normalizeEmail(email))
  // someone who is a member already keeps their history
  await db
    .insert(members)
    .values({
      conversationId: id,
      userId,
      fromSeq: conversation.lastSeq,
      lastReadSeq: conversation.lastSeq,
      joinedAt: now(),
    })
    .onConflictDoNothing()
  return { body: { conversation: await conversationFor(me.id, id) } }
}))

chatRouter.delete('/conversations/:id/members/:userId', handle(async (req, me) => {
  const id = param(req, 'id')
  const userId = param(req, 'userId')
  const { conversation } = await requireMember(id, me.id)
  if (conversation.title === null) throw new HttpError(400, 'Not a group')
  if (userId !== me.id && conversation.ownerId !== me.id) {
    throw new HttpError(403, 'Only the owner can remove people')
  }

  const current = await membersOf(id)
  if (!current.some(m => m.userId === userId)) throw new HttpError(404, 'Not a member of this group')

  const remove = db.delete(members).where(and(eq(members.conversationId, id), eq(members.userId, userId)))
  if (userId === conversation.ownerId) {
    // the group would be stuck without an owner: the longest-standing member takes over
    const next = current.find(m => m.userId !== userId)
    await db.batch([
      remove,
      db.update(conversations).set({ ownerId: next?.userId ?? null }).where(eq(conversations.id, id)),
    ])
  } else {
    await remove
  }
  return { body: { ok: true } }
}))

chatRouter.patch('/messages/:id', handle(async (req, me, input) => {
  const { message, member } = await requireOwnMessage(param(req, 'id'), me.id)
  if (message.deletedAt) throw new HttpError(409, 'The message is deleted')
  const body = readBody(input['body'])
  if (body === message.body) return { body: { message: await viewOne(message, member.fromSeq) } }

  const changed = { ...message, body, editedAt: now() }
  await db.update(messages).set({ body, editedAt: changed.editedAt }).where(eq(messages.id, message.id))
  await announce('message-changed', changed)
  return { body: { message: await viewOne(changed, member.fromSeq) } }
}))

chatRouter.delete('/messages/:id', handle(async (req, me) => {
  const { message } = await requireOwnMessage(param(req, 'id'), me.id)
  if (!message.deletedAt) {
    const changed = { ...message, body: '', deletedAt: now() }
    await db.update(messages).set({ body: '', deletedAt: changed.deletedAt }).where(eq(messages.id, message.id))
    await announce('message-changed', changed)
  }
  return { body: { ok: true } }
}))

chatRouter.get('/events', (_req: Request, res: Response) => {
  const me = res.locals['authUser'] as User
  openStream(me.id, res.locals['authSession'].id, res)
})
