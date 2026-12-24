import express from 'express'
import type { ErrorRequestHandler, Request, Response, Router } from 'express'
import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { db } from '../db/index'
import { requireAuth, type Session, type User } from '../sedim/auth'
import { users } from '../sedim/auth/schema'
import { openStream, publish } from './events'
import { conversations, members, messages } from './schema'

const PAGE_SIZE = 50
const MAX_BODY_CHARS = 4000
const MAX_TITLE_CHARS = 200
const MAX_EMAILS = 100

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const fail = (status: number, message: string): never => { throw new HttpError(status, message) }

// ── Serialisation of work ─────────────────────────────────────
// There is one server process, so running chat requests one at a time makes every
// "check, then write" safe and sends events in seq order. SQLite works one query
// at a time anyway.
let queue: Promise<unknown> = Promise.resolve()
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.catch(() => {})
  return result
}

type Handler = (req: Request, me: User) => Promise<{ status?: number; json: unknown }>

const route = (handler: Handler) => async (req: Request, res: Response) => {
  const { status = 200, json } = await exclusive(() => handler(req, res.locals['authUser'] as User))
  res.status(status).json(json)
}

// ── Input ─────────────────────────────────────────────────────

const field = (req: Request, name: string): unknown => (req.body as Record<string, unknown> | undefined)?.[name]
const param = (req: Request, name: string) => req.params[name] as string

// same form as the auth module stores
const normalizeEmail = (email: string) => email.trim().toLowerCase()
const domainOf = (email: string) => {
  const at = email.lastIndexOf('@')
  return at < 0 ? null : email.slice(at + 1)
}

function readBody(req: Request): string {
  const body = field(req, 'body')
  // counted in code points, so that an emoji is not two characters
  if (typeof body !== 'string' || body === '' || body.length > MAX_BODY_CHARS * 2 || [...body].length > MAX_BODY_CHARS) {
    return fail(400, `body must have 1 to ${MAX_BODY_CHARS} characters`)
  }
  return body
}

function isSeq(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

/** The user with that address, who must be at the same company as `me`. */
async function findColleague(me: User, email: string): Promise<User> {
  const domain = domainOf(me.email)
  // checked first, so that nobody learns who has an account elsewhere
  if (!domain || domainOf(email) !== domain) return fail(403, 'You can only talk to people at your company')
  const [user] = await db.select().from(users).where(eq(users.email, email))
  return user ?? fail(404, 'No user with that email')
}

// ── Queries ───────────────────────────────────────────────────

/** The conversation and the user's membership. 404 for outsiders, as for a missing one. */
async function access(conversationId: string, userId: string) {
  const [row] = await db.select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  return row ?? fail(404, 'Conversation not found')
}

const quoted = alias(messages, 'quoted')

const selectMessages = () => db
  .select({ message: messages, quoted: { id: quoted.id, seq: quoted.seq, body: quoted.body } })
  .from(messages)
  .leftJoin(quoted, eq(quoted.id, messages.replyToId))

type MessageRow = Awaited<ReturnType<typeof selectMessages>>[number]

/** A message as one member sees it: a quote must not show what was said before they joined. */
function view({ message, quoted }: MessageRow, joinedSeq: number) {
  const { clientId: _, replyToId: __, ...rest } = message
  return { ...rest, replyTo: quoted && quoted.seq > joinedSeq ? { id: quoted.id, body: quoted.body } : null }
}

async function messageById(id: string): Promise<MessageRow> {
  const [row] = await selectMessages().where(eq(messages.id, id))
  return row!
}

/** Sends the message to every member who can see it. */
async function broadcast(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  const recipients = await db.select().from(members)
    .where(and(eq(members.conversationId, row.message.conversationId), lt(members.joinedSeq, row.message.seq)))
  for (const member of recipients) {
    await publish(member.userId, { type, message: view(row, member.joinedSeq) })
  }
}

/** The conversations of a user, latest activity first. */
async function conversationList(userId: string, onlyId?: string) {
  const rows = await db.select({
    id: conversations.id,
    title: conversations.title,
    joinedSeq: members.joinedSeq,
    lastSeq: conversations.lastSeq,
    // column names are written out: drizzle leaves the table name off inside sql``
    unread: sql<number>`(
      select count(*) from chat_messages m
      where m.conversation_id = chat_members.conversation_id
        and m.seq > max(chat_members.read_seq, chat_members.joined_seq)
        and m.sender_id <> chat_members.user_id
        and m.deleted_at is null
    )`,
  })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.userId, userId), onlyId ? eq(conversations.id, onlyId) : undefined))
    .orderBy(desc(conversations.activity))
  if (rows.length === 0) return []

  const ids = rows.map(r => r.id)
  const everyone = await db.select().from(members).where(inArray(members.conversationId, ids))
  const newest = await selectMessages()
    .innerJoin(conversations, and(eq(conversations.id, messages.conversationId), eq(conversations.lastSeq, messages.seq)))
    .where(inArray(conversations.id, ids))

  const membersOf = new Map<string, { userId: string }[]>(ids.map(id => [id, []]))
  for (const m of everyone) membersOf.get(m.conversationId)!.push({ userId: m.userId })
  const newestOf = new Map(newest.map(r => [r.message.conversationId, r]))

  return rows.map(({ id, title, joinedSeq, lastSeq, unread }) => {
    const last = newestOf.get(id)
    return {
      id,
      title,
      members: membersOf.get(id)!,
      unread,
      lastMessage: last && lastSeq > joinedSeq ? view(last, joinedSeq) : null,
    }
  })
}

const oneConversation = async (userId: string, id: string) => (await conversationList(userId, id))[0]!

const nextActivity = sql<number>`(select coalesce(max(activity), 0) + 1 from chat_conversations)`

// ── Routes ────────────────────────────────────────────────────

export const chatRouter: Router = express.Router()

// The session cookie is SameSite=Lax and there is no CSRF token here. Other sites
// cannot send a JSON body, PATCH or DELETE without a CORS preflight, which fails.
// Keep it that way: no CORS headers, and no parser for form or text bodies.
chatRouter.use(requireAuth)
chatRouter.use(express.json())

chatRouter.post('/conversations', route(async (req, me) => {
  const emails = field(req, 'emails')
  const title = field(req, 'title') ?? null
  if (!Array.isArray(emails) || emails.length > MAX_EMAILS || !emails.every(e => typeof e === 'string')) {
    return fail(400, `emails must be a list of at most ${MAX_EMAILS} addresses`)
  }
  if (title !== null && (typeof title !== 'string' || title.trim() === '' || title.length > MAX_TITLE_CHARS)) {
    return fail(400, `title must have 1 to ${MAX_TITLE_CHARS} characters`)
  }
  const unique = [...new Set((emails as string[]).map(normalizeEmail))]
  const direct = title === null && unique.length === 1
  if (!direct && title === null) return fail(400, 'A group needs a title')
  if (direct && unique[0] === me.email) return fail(400, 'You cannot start a conversation with yourself')

  const others: User[] = []
  for (const email of unique) {
    if (email !== me.email) others.push(await findColleague(me, email))
  }

  const directKey = direct ? [me.id, others[0]!.id].sort().join(':') : null
  if (directKey) {
    const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
    if (existing) return { json: { conversation: await oneConversation(me.id, existing.id) } }
  }

  const id = crypto.randomUUID()
  await db.batch([
    db.insert(conversations).values({
      id,
      title: title as string | null,
      ownerId: direct ? null : me.id,
      directKey,
      activity: nextActivity,
    }),
    db.insert(members).values([me, ...others].map(u => ({ conversationId: id, userId: u.id, joinedSeq: 0, readSeq: 0 }))),
  ])
  return { status: 201, json: { conversation: await oneConversation(me.id, id) } }
}))

chatRouter.get('/conversations', route(async (_req, me) => ({
  json: { conversations: await conversationList(me.id) },
})))

chatRouter.get('/conversations/:id/messages', route(async (req, me) => {
  const { conversation, member } = await access(param(req, 'id'), me.id)
  const raw = req.query['before']
  let before: number | undefined
  if (raw !== undefined) {
    before = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN
    if (!isSeq(before)) return fail(400, 'before must be a message number')
  }
  const rows = await selectMessages()
    .where(and(
      eq(messages.conversationId, conversation.id),
      gt(messages.seq, member.joinedSeq),
      before === undefined ? undefined : lt(messages.seq, before),
    ))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  return { json: { messages: rows.reverse().map(r => view(r, member.joinedSeq)) } }
}))

chatRouter.post('/conversations/:id/messages', route(async (req, me) => {
  const { conversation, member } = await access(param(req, 'id'), me.id)
  const body = readBody(req)
  const clientId = field(req, 'clientId')
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    return fail(400, 'clientId must be 1 to 64 letters and digits')
  }

  // a repeat after a lost connection: the message is there and was sent to the members
  const [sent] = await selectMessages().where(and(
    eq(messages.conversationId, conversation.id),
    eq(messages.senderId, me.id),
    eq(messages.clientId, clientId),
  ))
  if (sent) return { json: { message: view(sent, member.joinedSeq) } }

  const replyTo = field(req, 'replyTo') ?? null
  if (replyTo !== null) {
    if (typeof replyTo !== 'string') return fail(400, 'replyTo must be a message id')
    const [target] = await db.select().from(messages).where(and(
      eq(messages.id, replyTo),
      eq(messages.conversationId, conversation.id),
      gt(messages.seq, member.joinedSeq),
    ))
    if (!target) return fail(400, 'replyTo is not a message of this conversation')
  }

  const id = crypto.randomUUID()
  const seq = conversation.lastSeq + 1
  await db.batch([
    db.insert(messages).values({
      id, conversationId: conversation.id, seq, senderId: me.id, clientId, body,
      replyToId: replyTo as string | null, createdAt: new Date(),
    }),
    db.update(conversations).set({ lastSeq: seq, activity: nextActivity }).where(eq(conversations.id, conversation.id)),
  ])
  const row = await messageById(id)
  await broadcast('message', row)
  return { status: 201, json: { message: view(row, member.joinedSeq) } }
}))

chatRouter.post('/conversations/:id/read', route(async (req, me) => {
  const { conversation } = await access(param(req, 'id'), me.id)
  const seq = field(req, 'seq')
  if (!isSeq(seq)) return fail(400, 'seq must be a message number')
  // never goes back, and never covers messages that do not exist yet
  await db.update(members)
    .set({ readSeq: sql`max(read_seq, ${Math.min(seq, conversation.lastSeq)})` })
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, me.id)))
  return { json: { ok: true } }
}))

chatRouter.post('/conversations/:id/members', route(async (req, me) => {
  const { conversation } = await access(param(req, 'id'), me.id)
  if (conversation.directKey) return fail(400, 'Not a group')
  if (conversation.ownerId !== me.id) return fail(403, 'Only the owner can add people')
  const email = field(req, 'email')
  if (typeof email !== 'string') return fail(400, 'email required')
  const user = await findColleague(me, normalizeEmail(email))
  // someone who is a member already keeps their history
  await db.insert(members)
    .values({ conversationId: conversation.id, userId: user.id, joinedSeq: conversation.lastSeq, readSeq: conversation.lastSeq })
    .onConflictDoNothing()
  return { json: { ok: true } }
}))

chatRouter.delete('/conversations/:id/members/:userId', route(async (req, me) => {
  const { conversation } = await access(param(req, 'id'), me.id)
  const userId = param(req, 'userId')
  if (conversation.directKey) return fail(400, 'Not a group')
  if (userId !== me.id && conversation.ownerId !== me.id) return fail(403, 'Only the owner can remove people')
  const removed = await db.delete(members)
    .where(and(eq(members.conversationId, conversation.id), eq(members.userId, userId)))
    .returning()
  if (removed.length === 0) return fail(404, 'Not a member')
  return { json: { ok: true } }
}))

/** The user's own message, in a conversation they are still in. */
async function ownMessage(id: string, userId: string) {
  const [row] = await db.select({ message: messages, joinedSeq: members.joinedSeq })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(and(eq(messages.id, id), gt(messages.seq, members.joinedSeq)))
  if (!row) return fail(404, 'Message not found')
  if (row.message.senderId !== userId) return fail(403, 'Not your message')
  return row
}

chatRouter.patch('/messages/:id', route(async (req, me) => {
  const { message, joinedSeq } = await ownMessage(param(req, 'id'), me.id)
  if (message.deletedAt) return fail(409, 'The message is deleted')
  const body = readBody(req)
  await db.update(messages).set({ body, editedAt: new Date() }).where(eq(messages.id, message.id))
  const row = await messageById(message.id)
  await broadcast('message-changed', row)
  return { json: { message: view(row, joinedSeq) } }
}))

chatRouter.delete('/messages/:id', route(async (req, me) => {
  const { message } = await ownMessage(param(req, 'id'), me.id)
  const removed = await db.update(messages)
    .set({ body: '', deletedAt: new Date() })
    .where(and(eq(messages.id, message.id), isNull(messages.deletedAt)))
    .returning()
  if (removed.length > 0) {
    await broadcast('message-changed', await messageById(message.id))
    // replies show the text too, so clients have to drop it there as well
    const replies = await selectMessages().where(eq(messages.replyToId, message.id))
    for (const reply of replies) await broadcast('message-changed', reply)
  }
  return { json: { ok: true } }
}))

chatRouter.get('/events', (_req, res) => {
  openStream((res.locals['authUser'] as User).id, (res.locals['authSession'] as Session).id, res)
})

chatRouter.use((_req, res) => { res.status(404).json({ error: 'Not found' }) })

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  // body-parser errors carry a status too
  const status = (err as { status?: number }).status
  if (status && status >= 400 && status < 500) {
    res.status(status).json({ error: (err as Error).message })
    return
  }
  console.error(err)
  res.status(500).json({ error: 'Internal server error' })
}
chatRouter.use(onError)
