import express, { type Request, type Response, type Router } from 'express'
import { and, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../db/index'
import { requireAuth, type Session, type User } from '../sedim/auth'
import { users } from '../sedim/auth/schema'
import { conversations, members, messages } from './schema'
import { present, selectMessages, type MessageRow } from './messages'
import { publish, subscribe } from './events'
import { HttpError } from './http'

const PAGE_SIZE = 50
const MAX_BODY_CHARS = 4000
const MAX_TITLE_CHARS = 200
const MAX_EMAILS = 200

// ── Writes run one at a time ──────────────────────────────────
// Each one checks something and then acts on it, so two must not interleave.
// This also makes events go out in the order of `seq`. One process only.

let queue: Promise<unknown> = Promise.resolve()

function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task)
  queue = result.catch(() => {})
  return result
}

// ── Input ─────────────────────────────────────────────────────

const currentUser = (res: Response): User => res.locals['authUser'] as User

// Only JSON requests are parsed. That is the CSRF protection of these routes: another
// site cannot send JSON, PATCH or DELETE with the user's cookie without a CORS preflight.
function field(req: Request, name: string): unknown {
  return (req.body as Record<string, unknown> | undefined)?.[name]
}

/** Length in characters, not UTF-16 units. NUL would cut the text short in SQLite. */
function isTextUpTo(value: unknown, max: number): value is string {
  return typeof value === 'string' && value !== '' && value.length <= max * 2 && [...value].length <= max && !value.includes('\0')
}

function messageBody(req: Request): string {
  const body = field(req, 'body')
  if (!isTextUpTo(body, MAX_BODY_CHARS)) throw new HttpError(400, `body must have 1 to ${MAX_BODY_CHARS} characters`)
  return body
}

function wholeNumber(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new HttpError(400, `${name} must be a whole number`)
  return value as number
}

// ── People ────────────────────────────────────────────────────

const normalizeEmail = (email: string) => email.trim().toLowerCase()

function domainOf(email: string): string | null {
  const parts = email.split('@')
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : null
}

/** The users behind these addresses. The domain is checked first, so other companies' accounts stay unknown. */
async function findColleagues(me: User, emails: string[]): Promise<User[]> {
  const domain = domainOf(me.email)
  if (emails.some(email => !domain || domainOf(email) !== domain)) {
    throw new HttpError(403, 'You can only talk to people with your email domain')
  }
  if (emails.length === 0) return []
  const found = await db.select().from(users).where(inArray(users.email, emails))
  if (found.length !== emails.length) throw new HttpError(404, 'No user with that email')
  return found
}

// ── Conversations ─────────────────────────────────────────────

/** The conversation and the user's membership. A stranger learns nothing, not even that it exists. */
async function membership(conversationId: string, userId: string) {
  const [row] = await db
    .select({ conversation: conversations, member: members })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  if (!row) throw new HttpError(404, 'Conversation not found')
  return row
}

const nextActivity = () =>
  sql<number>`max(${Date.now()}, coalesce((select max(activity) from ${conversations}), 0) + 1)`

/** The user's conversations as the API shows them, latest activity first. */
async function listConversations(userId: string, conversationId?: string) {
  const mine = and(eq(members.userId, userId), conversationId ? eq(members.conversationId, conversationId) : undefined)
  const rows = await db
    .select({
      id: conversations.id,
      title: conversations.title,
      lastSeq: conversations.lastSeq,
      fromSeq: members.fromSeq,
      unread: sql<number>`(
        select count(*) from chat_messages as m
        where m.conversation_id = chat_members.conversation_id
          and m.seq > max(chat_members.read_seq, chat_members.from_seq)
          and m.sender_id <> chat_members.user_id
          and m.deleted_at is null)`,
    })
    .from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(mine)
    .orderBy(desc(conversations.activity))
  if (rows.length === 0) return []

  const myIds = db.select({ id: members.conversationId }).from(members).where(mine)
  const everyone = await db
    .select({ conversationId: members.conversationId, userId: members.userId })
    .from(members)
    .where(inArray(members.conversationId, myIds))
  const membersOf = new Map<string, { userId: string }[]>()
  for (const { conversationId, userId } of everyone) {
    const list = membersOf.get(conversationId) ?? []
    membersOf.set(conversationId, list)
    list.push({ userId })
  }

  // the newest message of each conversation, if the user can see it
  const newest = await selectMessages(
    sql`(${messages.conversationId}, ${messages.seq}) in (
      select c.id, c.last_seq from chat_conversations as c
      join chat_members as cm on cm.conversation_id = c.id
      where cm.user_id = ${userId} and c.last_seq > cm.from_seq)`,
  )
  const newestOf = new Map(newest.map(row => [row.message.conversationId, row]))

  return rows.map(({ id, title, unread, fromSeq }) => {
    const last = newestOf.get(id)
    return {
      id,
      title,
      members: membersOf.get(id) ?? [],
      unread,
      lastMessage: last ? present(last, fromSeq) : null,
    }
  })
}

async function findMessage(id: string): Promise<MessageRow> {
  const [row] = await selectMessages(eq(messages.id, id))
  if (!row) throw new HttpError(404, 'Message not found')
  return row
}

/** A message the user wrote and can still see, so that it can be changed. */
async function ownMessage(id: string, userId: string) {
  const row = await findMessage(id)
  const [member] = await db
    .select()
    .from(members)
    .where(and(eq(members.conversationId, row.message.conversationId), eq(members.userId, userId)))
  if (!member || row.message.seq <= member.fromSeq) throw new HttpError(404, 'Message not found')
  if (row.message.senderId !== userId) throw new HttpError(403, 'You can only change your own messages')
  return { row, member }
}

// ── Routes ────────────────────────────────────────────────────

export const chatRouter: Router = express.Router()
chatRouter.use(requireAuth, express.json())

chatRouter.post('/conversations', async (req, res) => {
  const me = currentUser(res)
  const emails = field(req, 'emails')
  const title = field(req, 'title') ?? null
  if (!Array.isArray(emails) || emails.length > MAX_EMAILS || !emails.every(e => typeof e === 'string')) {
    throw new HttpError(400, `emails must be a list of at most ${MAX_EMAILS} addresses`)
  }
  const unique = [...new Set((emails as string[]).map(normalizeEmail))]
  const isGroup = !(unique.length === 1 && title === null)
  if (isGroup && !(isTextUpTo(title, MAX_TITLE_CHARS) && title.trim())) {
    throw new HttpError(400, `A group needs a title of 1 to ${MAX_TITLE_CHARS} characters`)
  }
  if (!isGroup && unique[0] === me.email) throw new HttpError(400, 'You cannot start a conversation with yourself')

  const { id, created } = await exclusive(async () => {
    const others = await findColleagues(me, unique.filter(email => email !== me.email))
    const directKey = isGroup ? null : [me.id, others[0]!.id].sort().join(':')
    if (directKey) {
      const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
      if (existing) return { id: existing.id, created: false }
    }
    const id = crypto.randomUUID()
    await db.batch([
      db.insert(conversations).values({
        id,
        isGroup,
        title: isGroup ? (title as string).trim() : null,
        ownerId: isGroup ? me.id : null,
        directKey,
        activity: nextActivity(),
      }),
      db.insert(members).values(
        [me, ...others].map(user => ({ conversationId: id, userId: user.id, fromSeq: 0, readSeq: 0 })),
      ),
    ])
    return { id, created: true }
  })

  const [conversation] = await listConversations(me.id, id)
  res.status(created ? 201 : 200).json({ conversation })
})

chatRouter.get('/conversations', async (_req, res) => {
  res.json({ conversations: await listConversations(currentUser(res).id) })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const { member } = await membership(req.params.id, currentUser(res).id)
  const { before } = req.query
  const beforeSeq = before === undefined
    ? undefined
    : wholeNumber(typeof before === 'string' && /^\d+$/.test(before) ? Number(before) : null, 'before')
  const rows = await selectMessages(and(
    eq(messages.conversationId, req.params.id),
    gt(messages.seq, member.fromSeq),
    beforeSeq === undefined ? undefined : lt(messages.seq, beforeSeq),
  )).orderBy(desc(messages.seq)).limit(PAGE_SIZE)
  res.json({ messages: rows.reverse().map(row => present(row, member.fromSeq)) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = currentUser(res)
  const conversationId = req.params.id
  const body = messageBody(req)
  const clientId = field(req, 'clientId')
  const replyTo = field(req, 'replyTo') ?? null
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  if (replyTo !== null && typeof replyTo !== 'string') throw new HttpError(400, 'replyTo must be a message id')

  const result = await exclusive(async () => {
    const { conversation, member } = await membership(conversationId, me.id)
    const sent = and(
      eq(messages.conversationId, conversationId),
      eq(messages.senderId, me.id),
      eq(messages.clientId, clientId),
    )
    // a repeat of a message that arrived: answer with it, store and announce nothing
    const [earlier] = await selectMessages(sent)
    if (earlier) return { status: 200, message: present(earlier, member.fromSeq) }

    if (replyTo !== null) {
      const [parent] = await db.select().from(messages).where(eq(messages.id, replyTo))
      if (!parent || parent.conversationId !== conversationId || parent.seq <= member.fromSeq) {
        throw new HttpError(400, 'replyTo is not a message of this conversation')
      }
    }

    const id = crypto.randomUUID()
    const seq = conversation.lastSeq + 1
    await db.batch([
      db.insert(messages).values({
        id, conversationId, seq, senderId: me.id, body, replyToId: replyTo, clientId, createdAt: new Date(),
      }),
      db.update(conversations).set({ lastSeq: seq, activity: nextActivity() }).where(eq(conversations.id, conversationId)),
    ])
    const row = await findMessage(id)
    await publish('message', row)
    return { status: 201, message: present(row, member.fromSeq) }
  })
  res.status(result.status).json({ message: result.message })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const me = currentUser(res)
  const seq = wholeNumber(field(req, 'seq'), 'seq')
  await exclusive(async () => {
    const { conversation, member } = await membership(req.params.id, me.id)
    // never backwards, and never ahead of what exists
    const readSeq = Math.max(member.readSeq, Math.min(seq, conversation.lastSeq))
    await db
      .update(members)
      .set({ readSeq })
      .where(and(eq(members.conversationId, req.params.id), eq(members.userId, me.id)))
  })
  res.json({ ok: true })
})

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = currentUser(res)
  const email = field(req, 'email')
  if (typeof email !== 'string' || !email) throw new HttpError(400, 'email is required')
  await exclusive(async () => {
    const { conversation } = await membership(req.params.id, me.id)
    if (!conversation.isGroup) throw new HttpError(400, 'Only a group can get more members')
    if (conversation.ownerId !== me.id) throw new HttpError(403, 'Only the owner can add people')
    const [user] = await findColleagues(me, [normalizeEmail(email)])
    // someone who is a member already keeps their history
    await db
      .insert(members)
      .values({ conversationId: conversation.id, userId: user!.id, fromSeq: conversation.lastSeq, readSeq: conversation.lastSeq })
      .onConflictDoNothing()
  })
  res.json({ ok: true })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = currentUser(res)
  const { id, userId } = req.params
  await exclusive(async () => {
    const { conversation } = await membership(id, me.id)
    if (!conversation.isGroup) throw new HttpError(400, 'You cannot leave or change a one-to-one conversation')
    if (userId !== me.id && conversation.ownerId !== me.id) throw new HttpError(403, 'Only the owner can remove people')
    const removed = await db
      .delete(members)
      .where(and(eq(members.conversationId, id), eq(members.userId, userId)))
      .returning()
    if (removed.length === 0) throw new HttpError(404, 'Not a member of this group')
  })
  res.json({ ok: true })
})

chatRouter.patch('/messages/:id', async (req, res) => {
  const me = currentUser(res)
  const body = messageBody(req)
  const message = await exclusive(async () => {
    const { row, member } = await ownMessage(req.params.id, me.id)
    if (row.message.deletedAt) throw new HttpError(409, 'The message is deleted')
    await db.update(messages).set({ body, editedAt: new Date() }).where(eq(messages.id, row.message.id))
    const changed = await findMessage(row.message.id)
    await publish('message-changed', changed)
    return present(changed, member.fromSeq)
  })
  res.json({ message })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const me = currentUser(res)
  await exclusive(async () => {
    const { row } = await ownMessage(req.params.id, me.id)
    if (row.message.deletedAt) return
    await db.update(messages).set({ body: '', deletedAt: new Date() }).where(eq(messages.id, row.message.id))
    await publish('message-changed', await findMessage(row.message.id))
  })
  res.json({ ok: true })
})

chatRouter.get('/events', (_req, res) => {
  subscribe(currentUser(res).id, (res.locals['authSession'] as Session).id, res)
})

chatRouter.use(() => {
  throw new HttpError(404, 'Not found')
})
