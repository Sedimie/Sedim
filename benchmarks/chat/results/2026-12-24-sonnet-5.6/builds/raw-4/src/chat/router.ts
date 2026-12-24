import express from 'express'
import type { Request, Response, Router } from 'express'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { db } from '../db/index'
import { users } from '../sedim/auth/schema'
import type { User } from '../sedim/auth/adapters/types'
import type { Session } from '../sedim/auth/core/session'
import { conversations, members, messages } from './schema'
import { connect, publish } from './events'

const PAGE_SIZE = 50
const MAX_BODY_CHARS = 4000
const MAX_TITLE_CHARS = 200

type MessageRow = typeof messages.$inferSelect
type Member = typeof members.$inferSelect
type Conversation = typeof conversations.$inferSelect

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const me = (res: Response): User => res.locals['authUser']

// ── Writes ────────────────────────────────────────────────────

// Every write that first reads (membership, last seq, existing clientId) runs alone,
// so what it read is still true when it writes. There is one server process.
let lastWrite: Promise<unknown> = Promise.resolve()
function exclusively<T>(fn: () => Promise<T>): Promise<T> {
  const result = lastWrite.then(fn)
  lastWrite = result.catch(() => {})
  return result
}

let lastStamp = 0
const stamp = () => (lastStamp = Math.max(Date.now(), lastStamp + 1))

// ── Input ─────────────────────────────────────────────────────

const input = (req: Request): Record<string, unknown> => req.body ?? {}

function parseBody(value: unknown): string {
  // SQLite cuts text off at a NUL character
  if (typeof value !== 'string' || value === '' || value.includes('\0') || [...value].length > MAX_BODY_CHARS) {
    throw new HttpError(400, `body must be 1 to ${MAX_BODY_CHARS} characters`)
  }
  return value
}

function parseSeq(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, `${name} must be a whole number`)
  }
  return value
}

/** Emails are stored trimmed and lowercased by the auth module. */
function parseEmail(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new HttpError(400, 'email required')
  return value.trim().toLowerCase()
}

const domainOf = (email: string): string | null => {
  const at = email.lastIndexOf('@')
  return at > 0 && at < email.length - 1 ? email.slice(at + 1) : null
}

/** A user from the caller's company. Unknown and foreign emails get the same answer. */
async function colleague(user: User, email: string): Promise<User['id']> {
  const domain = domainOf(user.email)
  if (domain !== null && domainOf(email) === domain) {
    const [found] = await db.select({ id: users.id }).from(users).where(eq(users.email, email))
    if (found) return found.id
  }
  throw new HttpError(404, 'no such user in your company')
}

// ── Access ────────────────────────────────────────────────────

const isMember = (conversationId: string, userId: string) =>
  and(eq(members.conversationId, conversationId), eq(members.userId, userId))

/** The conversation and the user's membership. A stranger cannot tell it exists. */
async function access(conversationId: string, userId: string): Promise<{ conversation: Conversation; member: Member }> {
  const [row] = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(isMember(conversationId, userId))
  if (!row) throw new HttpError(404, 'conversation not found')
  return row
}

async function ownMessage(messageId: string, userId: string) {
  const [row] = await db
    .select({ message: messages, member: members })
    .from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(and(eq(messages.id, messageId), gt(messages.seq, members.joinedSeq)))
  if (!row) throw new HttpError(404, 'message not found')
  if (row.message.senderId !== userId) throw new HttpError(403, 'not your message')
  return row
}

// ── Output ────────────────────────────────────────────────────

/**
 * Returns a function that shapes a message for a viewer who joined at `joinedSeq`.
 * The text of a replied-to message from before that stays hidden.
 */
async function presenter(rows: MessageRow[]) {
  const ids = [...new Set(rows.flatMap(r => r.replyTo ?? []))]
  const targets = ids.length
    ? await db.select({ id: messages.id, seq: messages.seq, body: messages.body }).from(messages).where(inArray(messages.id, ids))
    : []
  const byId = new Map(targets.map(t => [t.id, t]))
  return (row: MessageRow, joinedSeq: number) => {
    const target = row.replyTo === null ? undefined : byId.get(row.replyTo)
    const { clientId: _, replyTo: __, ...message } = row
    return { ...message, replyTo: target ? { id: target.id, body: target.seq > joinedSeq ? target.body : '' } : null }
  }
}

/** The user's conversations, or only the one asked for, latest activity first. */
async function conversationsOf(userId: string, conversationId?: string) {
  const mine = and(eq(members.userId, userId), conversationId ? eq(members.conversationId, conversationId) : undefined)
  const rows = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(mine)
    .orderBy(desc(sql`max(${conversations.activity}, ${members.joinedActivity})`))
  if (rows.length === 0) return []
  const ids = rows.map(r => r.conversation.id)

  const everyone = await db
    .select({ conversationId: members.conversationId, userId: members.userId })
    .from(members)
    .where(inArray(members.conversationId, ids))

  const unread = await db
    .select({ conversationId: messages.conversationId, n: count() })
    .from(members)
    .innerJoin(messages, and(
      eq(messages.conversationId, members.conversationId),
      gt(messages.seq, sql`max(${members.readSeq}, ${members.joinedSeq})`),
      ne(messages.senderId, userId),
      isNull(messages.deletedAt),
    ))
    .where(mine)
    .groupBy(messages.conversationId)

  const last = (await db
    .select({ message: messages })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .innerJoin(messages, and(
      eq(messages.conversationId, conversations.id),
      eq(messages.seq, conversations.lastSeq),
      gt(messages.seq, members.joinedSeq),
    ))
    .where(mine)).map(r => r.message)
  const present = await presenter(last)

  return rows.map(({ conversation: { id, title }, member }) => {
    const lastRow = last.find(m => m.conversationId === id)
    return {
      id,
      title,
      members: everyone.filter(m => m.conversationId === id).map(m => ({ userId: m.userId })),
      unread: unread.find(u => u.conversationId === id)?.n ?? 0,
      lastMessage: lastRow ? present(lastRow, member.joinedSeq) : null,
    }
  })
}

async function announce(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  const audience = await db
    .select()
    .from(members)
    .where(and(eq(members.conversationId, row.conversationId), lt(members.joinedSeq, row.seq)))
  const present = await presenter([row])
  publish(audience.map(m => ({ userId: m.userId, event: { type, message: present(row, m.joinedSeq) } })))
}

// ── Routes ────────────────────────────────────────────────────

/** Mount behind requireAuth and a JSON body parser. */
export const chatRouter: Router = express.Router()

chatRouter.post('/conversations', async (req, res) => {
  const user = me(res)
  const { emails, title: rawTitle } = input(req)
  if (!Array.isArray(emails)) throw new HttpError(400, 'emails must be a list')
  const list = [...new Set(emails.map(parseEmail))]

  let title: string | null = null
  if (rawTitle !== undefined && rawTitle !== null) {
    title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
    if (title === '' || title.includes('\0') || [...title].length > MAX_TITLE_CHARS) {
      throw new HttpError(400, `title must be 1 to ${MAX_TITLE_CHARS} characters`)
    }
  }
  const direct = title === null && list.length === 1
  if (!direct && title === null) throw new HttpError(400, 'a group needs a title')
  if (direct && list[0] === user.email) throw new HttpError(400, 'you cannot start a conversation with yourself')

  const others: string[] = []
  for (const email of list) {
    if (email !== user.email) others.push(await colleague(user, email))
  }

  const { id, created } = await exclusively(async () => {
    const directKey = direct ? [user.id, others[0]].sort().join(':') : null
    if (directKey) {
      const [existing] = await db.select({ id: conversations.id }).from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return { id: existing.id, created: false }
    }
    const id = crypto.randomUUID()
    const now = stamp()
    await db.batch([
      db.insert(conversations).values({ id, title, ownerId: direct ? null : user.id, directKey, activity: now }),
      db.insert(members).values([user.id, ...others].map(userId => (
        { conversationId: id, userId, joinedSeq: 0, readSeq: 0, joinedActivity: now }
      ))),
    ])
    return { id, created: true }
  })
  const [conversation] = await conversationsOf(user.id, id)
  res.status(created ? 201 : 200).json({ conversation })
})

chatRouter.get('/conversations', async (_req, res) => {
  res.json({ conversations: await conversationsOf(me(res).id) })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const { member } = await access(req.params.id, me(res).id)
  const raw = req.query['before']
  const before = raw === undefined
    ? undefined
    : parseSeq(typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw, 'before')
  const rows = await db
    .select()
    .from(messages)
    .where(and(
      eq(messages.conversationId, req.params.id),
      gt(messages.seq, member.joinedSeq),
      before === undefined ? undefined : lt(messages.seq, before),
    ))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  const present = await presenter(rows)
  res.json({ messages: rows.reverse().map(r => present(r, member.joinedSeq)) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const userId = me(res).id
  const conversationId = req.params.id
  const { body: rawBody, clientId, replyTo = null } = input(req)
  const body = parseBody(rawBody)
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  if (replyTo !== null && typeof replyTo !== 'string') throw new HttpError(400, 'replyTo must be a message id')

  const { message, created } = await exclusively(async () => {
    const { conversation, member } = await access(conversationId, userId)
    const [sent] = await db.select().from(messages).where(and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderId, userId),
      eq(messages.clientId, clientId),
    ))
    // a repeat after a lost connection: answer with the stored message, announce nothing
    if (sent) return { message: (await presenter([sent]))(sent, member.joinedSeq), created: false }

    if (replyTo !== null) {
      const [target] = await db.select({ id: messages.id }).from(messages).where(and(
        eq(messages.id, replyTo),
        eq(messages.conversationId, conversationId),
        gt(messages.seq, member.joinedSeq),
      ))
      if (!target) throw new HttpError(400, 'replyTo is not a message of this conversation')
    }

    const seq = conversation.lastSeq + 1
    const [inserted] = await db.batch([
      db.insert(messages).values({
        id: crypto.randomUUID(), conversationId, seq, senderId: userId, clientId, body, replyTo, createdAt: new Date(),
      }).returning(),
      db.update(conversations).set({ lastSeq: seq, activity: stamp() }).where(eq(conversations.id, conversationId)),
    ])
    const row = inserted[0]!
    await announce('message', row)
    return { message: (await presenter([row]))(row, member.joinedSeq), created: true }
  })
  res.status(created ? 201 : 200).json({ message })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const userId = me(res).id
  const seq = parseSeq(input(req)['seq'], 'seq')
  const { conversation } = await access(req.params.id, userId)
  // never backwards, and never past what exists
  await db
    .update(members)
    .set({ readSeq: sql`max(${members.readSeq}, ${Math.min(seq, conversation.lastSeq)})` })
    .where(isMember(conversation.id, userId))
  res.json({ ok: true })
})

async function group(conversationId: string, userId: string): Promise<Conversation> {
  const { conversation } = await access(conversationId, userId)
  if (conversation.ownerId === null) throw new HttpError(400, 'members of a one-to-one conversation cannot change')
  return conversation
}

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const user = me(res)
  const email = parseEmail(input(req)['email'])
  await exclusively(async () => {
    const conversation = await group(req.params.id, user.id)
    if (conversation.ownerId !== user.id) throw new HttpError(403, 'only the owner can add people')
    const userId = await colleague(user, email)
    await db.insert(members).values({
      conversationId: conversation.id,
      userId,
      joinedSeq: conversation.lastSeq,
      readSeq: conversation.lastSeq,
      joinedActivity: stamp(),
    }).onConflictDoNothing()
  })
  res.json({ ok: true })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const userId = me(res).id
  const target = req.params.userId
  await exclusively(async () => {
    const conversation = await group(req.params.id, userId)
    if (target !== userId && conversation.ownerId !== userId) {
      throw new HttpError(403, 'only the owner can remove people')
    }
    const [found] = await db.select().from(members).where(isMember(conversation.id, target))
    if (!found) throw new HttpError(404, 'not a member')

    const remove = db.delete(members).where(isMember(conversation.id, target))
    if (target !== conversation.ownerId) {
      await remove
      return
    }
    // the owner leaves: the longest-standing member takes over, so the group stays manageable
    const [heir] = await db
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.conversationId, conversation.id), ne(members.userId, target)))
      .orderBy(asc(members.joinedActivity), asc(members.userId))
      .limit(1)
    await db.batch([
      remove,
      db.update(conversations).set({ ownerId: heir?.userId ?? target }).where(eq(conversations.id, conversation.id)),
    ])
  })
  res.json({ ok: true })
})

chatRouter.patch('/messages/:id', async (req, res) => {
  const userId = me(res).id
  const body = parseBody(input(req)['body'])
  const message = await exclusively(async () => {
    const { message, member } = await ownMessage(req.params.id, userId)
    if (message.deletedAt) throw new HttpError(409, 'message was deleted')
    const [row] = await db.update(messages).set({ body, editedAt: new Date() }).where(eq(messages.id, message.id)).returning()
    await announce('message-changed', row!)
    return (await presenter([row!]))(row!, member.joinedSeq)
  })
  res.json({ message })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const userId = me(res).id
  await exclusively(async () => {
    const { message } = await ownMessage(req.params.id, userId)
    if (message.deletedAt) return
    const [row] = await db.update(messages).set({ body: '', deletedAt: new Date() }).where(eq(messages.id, message.id)).returning()
    await announce('message-changed', row!)
  })
  res.json({ ok: true })
})

chatRouter.get('/events', (_req, res) => {
  const session: Session = res.locals['authSession']
  connect(me(res).id, session.id, res)
})
