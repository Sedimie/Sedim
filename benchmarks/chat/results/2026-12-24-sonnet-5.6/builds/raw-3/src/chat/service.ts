import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { db } from '../db/index'
import { users } from '../sedim/auth/schema'
import type { User } from '../sedim/auth'
import { conversations, members, messages } from './schema'
import { messageRenderer, type MessageRow } from './messages'
import { publish } from './events'
import { HttpError } from './http-error'

const PAGE_SIZE = 50
const MAX_BODY = 4000
const MAX_TITLE = 200
const MAX_EMAILS = 500

// ── Concurrency ───────────────────────────────────────────────
// There is one server process, so running chat operations one at a time is enough to keep
// every "check, then write" correct: seq numbers, retries, one-to-one pairs, removed members.
// It also sends events in seq order. Writes of several rows use db.batch, which is atomic.
// (db.transaction would not do: with libsql, other queries of this process would hit SQLITE_BUSY.)

let tail: Promise<unknown> = Promise.resolve()

function exclusive<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args) => {
    const result = tail.then(() => fn(...args))
    tail = result.catch(() => {})
    return result
  }
}

// ── Helpers ───────────────────────────────────────────────────

const nextActivity = sql<number>`(select coalesce(max(activity), 0) + 1 from chat_conversations)`

const domainOf = (email: string) => (email.includes('@') ? email.slice(email.lastIndexOf('@') + 1) : '')

/** The account behind an email address, if the user may talk to it. */
async function findColleague(user: User, email: string): Promise<User> {
  // the domain comes first, so that nobody learns which addresses of other companies have accounts
  if (!domainOf(user.email) || domainOf(email) !== domainOf(user.email)) {
    throw new HttpError(403, 'You can only talk to people of your own company')
  }
  const [found] = await db.select().from(users).where(eq(users.email, email))
  if (!found) throw new HttpError(404, 'No user with that email')
  return found
}

function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'email required')
  return value.trim().toLowerCase()
}

/** The conversation and the user's membership. To others the conversation does not exist. */
async function membership(userId: string, conversationId: string) {
  const [row] = await db.select().from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  if (!row) throw new HttpError(404, 'Conversation not found')
  return { conversation: row.chat_conversations, member: row.chat_members }
}

async function group(userId: string, conversationId: string) {
  const found = await membership(userId, conversationId)
  if (found.conversation.directKey !== null) {
    throw new HttpError(400, 'The members of a one-to-one conversation cannot change')
  }
  return found
}

/** The user's conversations, or only the one asked for. */
async function loadConversations(userId: string, conversationId?: string) {
  const mine = and(eq(members.userId, userId), conversationId ? eq(members.conversationId, conversationId) : undefined)
  const own = await db.select().from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(mine)
    .orderBy(desc(conversations.activity))
  if (own.length === 0) return []

  const everyone = await db.select({ conversationId: members.conversationId, userId: members.userId }).from(members)
    .where(inArray(members.conversationId, db.select({ id: members.conversationId }).from(members).where(mine)))

  const unread = await db.select({ conversationId: messages.conversationId, n: count() }).from(members)
    .innerJoin(messages, and(
      eq(messages.conversationId, members.conversationId),
      gt(messages.seq, sql`max(${members.readSeq}, ${members.joinedSeq})`),
    ))
    .where(and(mine, ne(messages.senderId, userId), isNull(messages.deletedAt)))
    .groupBy(messages.conversationId)

  const latest = (await db.select().from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .innerJoin(messages, and(
      eq(messages.conversationId, conversations.id),
      eq(messages.seq, conversations.lastSeq),
      gt(messages.seq, members.joinedSeq),
    ))
    .where(mine)).map(r => r.chat_messages)
  const render = await messageRenderer(latest)

  const membersOf = new Map<string, { userId: string }[]>()
  for (const { conversationId, userId } of everyone) {
    const list = membersOf.get(conversationId) ?? []
    membersOf.set(conversationId, list)
    list.push({ userId })
  }
  const unreadOf = new Map(unread.map(u => [u.conversationId, u.n]))
  const latestOf = new Map(latest.map(m => [m.conversationId, m]))

  return own.map(({ chat_conversations: c, chat_members: me }) => {
    const last = latestOf.get(c.id)
    return {
      id: c.id,
      title: c.title,
      members: membersOf.get(c.id) ?? [],
      unread: unreadOf.get(c.id) ?? 0,
      lastMessage: last ? render(last, me.joinedSeq) : null,
    }
  })
}

async function view(userId: string, conversationId: string) {
  return (await loadConversations(userId, conversationId))[0]!
}

// ── Conversations ─────────────────────────────────────────────

export const listConversations = exclusive((user: User) => loadConversations(user.id))

export const createConversation = exclusive(async (user: User, emails: unknown, title: unknown) => {
  if (!Array.isArray(emails) || emails.length > MAX_EMAILS) {
    throw new HttpError(400, `emails must be a list of at most ${MAX_EMAILS} addresses`)
  }
  const others = [...new Set(emails.map(normalizeEmail))].filter(e => e !== user.email)
  const direct = title === undefined || title === null
  if (direct && others.length !== 1) {
    throw new HttpError(400, others.length ? 'A group needs a title' : 'Name someone other than yourself')
  }
  if (!direct && (typeof title !== 'string' || !title.trim() || title.length > MAX_TITLE)) {
    throw new HttpError(400, `title must have 1 to ${MAX_TITLE} characters`)
  }

  const ids: string[] = []
  for (const email of others) ids.push((await findColleague(user, email)).id)

  const directKey = direct ? [user.id, ids[0]!].sort().join(':') : null
  if (directKey) {
    const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, directKey))
    if (existing) return { conversation: await view(user.id, existing.id), created: false }
  }

  const id = crypto.randomUUID()
  await db.batch([
    db.insert(conversations).values({
      id,
      title: direct ? null : (title as string).trim(),
      ownerId: direct ? null : user.id,
      directKey,
      activity: nextActivity,
    }),
    db.insert(members).values([user.id, ...ids].map(userId => ({ conversationId: id, userId, joinedSeq: 0, readSeq: 0 }))),
  ])
  return { conversation: await view(user.id, id), created: true }
})

export const addMember = exclusive(async (user: User, conversationId: string, email: unknown) => {
  const { conversation } = await group(user.id, conversationId)
  if (conversation.ownerId !== user.id) throw new HttpError(403, 'Only the owner can add people')
  const added = await findColleague(user, normalizeEmail(email))
  // someone who is a member already keeps their history
  await db.insert(members)
    .values({ conversationId, userId: added.id, joinedSeq: conversation.lastSeq, readSeq: conversation.lastSeq })
    .onConflictDoNothing()
  return view(user.id, conversationId)
})

export const removeMember = exclusive(async (user: User, conversationId: string, userId: string) => {
  const { conversation } = await group(user.id, conversationId)
  if (userId !== user.id && conversation.ownerId !== user.id) {
    throw new HttpError(403, 'Only the owner can remove people')
  }
  const target = and(eq(members.conversationId, conversationId), eq(members.userId, userId))
  const [found] = await db.select().from(members).where(target)
  if (!found) throw new HttpError(404, 'Not a member')

  if (conversation.ownerId !== userId) {
    await db.delete(members).where(target)
    return
  }
  // the owner leaves: the longest-standing member takes over, or the group could never change again
  const [heir] = await db.select().from(members)
    .where(and(eq(members.conversationId, conversationId), ne(members.userId, userId)))
    .orderBy(asc(members.joinedSeq), asc(sql`rowid`))
    .limit(1)
  await db.batch([
    db.delete(members).where(target),
    db.update(conversations).set({ ownerId: heir?.userId ?? null }).where(eq(conversations.id, conversationId)),
  ])
})

// ── Messages ──────────────────────────────────────────────────

function checkBody(body: unknown): string {
  // counted in code points, so that an emoji is one character
  if (typeof body !== 'string' || !body || body.length > MAX_BODY * 2 || [...body].length > MAX_BODY) {
    throw new HttpError(400, `body must have 1 to ${MAX_BODY} characters`)
  }
  // SQLite text functions stop at a null character
  if (body.includes('\0')) throw new HttpError(400, 'body must not contain null characters')
  return body
}

async function renderOne(row: MessageRow, joinedSeq: number) {
  return (await messageRenderer([row]))(row, joinedSeq)
}

/** The change is saved by now, so a failure to notify must not fail the request. */
async function notify(type: 'message' | 'message-changed', row: MessageRow) {
  await publish(type, row).catch(console.error)
}

export const listMessages = exclusive(async (user: User, conversationId: string, before: number | undefined) => {
  const { member } = await membership(user.id, conversationId)
  const rows = await db.select().from(messages)
    .where(and(
      eq(messages.conversationId, conversationId),
      gt(messages.seq, member.joinedSeq),
      before === undefined ? undefined : lt(messages.seq, before),
    ))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  const render = await messageRenderer(rows)
  return rows.reverse().map(r => render(r, member.joinedSeq))
})

export const sendMessage = exclusive(async (user: User, conversationId: string, input: Record<string, unknown>) => {
  const { conversation, member } = await membership(user.id, conversationId)
  const { clientId, replyTo } = input
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  const body = checkBody(input['body'])

  const [sent] = await db.select().from(messages).where(and(
    eq(messages.conversationId, conversationId),
    eq(messages.senderId, user.id),
    eq(messages.clientId, clientId),
  ))
  if (sent) return { message: await renderOne(sent, member.joinedSeq), created: false }

  let replyToId: string | null = null
  if (replyTo !== undefined && replyTo !== null) {
    if (typeof replyTo !== 'string') throw new HttpError(400, 'replyTo must be a message id')
    const [target] = await db.select().from(messages).where(and(
      eq(messages.id, replyTo),
      eq(messages.conversationId, conversationId),
      gt(messages.seq, member.joinedSeq),
    ))
    if (!target) throw new HttpError(400, 'replyTo is not a message of this conversation')
    replyToId = target.id
  }

  const row: MessageRow = {
    id: crypto.randomUUID(),
    conversationId,
    seq: conversation.lastSeq + 1,
    senderId: user.id,
    body,
    clientId,
    replyToId,
    createdAt: new Date(),
    editedAt: null,
    deletedAt: null,
  }
  await db.batch([
    db.insert(messages).values(row),
    db.update(conversations).set({ lastSeq: row.seq, activity: nextActivity }).where(eq(conversations.id, conversationId)),
  ])
  await notify('message', row)
  return { message: await renderOne(row, member.joinedSeq), created: true }
})

export const markRead = exclusive(async (user: User, conversationId: string, seq: unknown) => {
  const { conversation } = await membership(user.id, conversationId)
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) throw new HttpError(400, 'seq must be a message number')
  // never backwards, and never past the newest message
  await db.update(members)
    .set({ readSeq: sql`max(${members.readSeq}, ${Math.min(seq, conversation.lastSeq)})` })
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, user.id)))
})

/** A message the user wrote and can still see. */
async function ownMessage(userId: string, messageId: string) {
  const [found] = await db.select().from(messages)
    .innerJoin(members, and(eq(members.conversationId, messages.conversationId), eq(members.userId, userId)))
    .where(and(eq(messages.id, messageId), gt(messages.seq, members.joinedSeq)))
  if (!found) throw new HttpError(404, 'Message not found')
  if (found.chat_messages.senderId !== userId) throw new HttpError(403, 'You can only change your own messages')
  return { row: found.chat_messages, member: found.chat_members }
}

export const editMessage = exclusive(async (user: User, messageId: string, body: unknown) => {
  const { row, member } = await ownMessage(user.id, messageId)
  if (row.deletedAt) throw new HttpError(409, 'The message was deleted')
  const changes = { body: checkBody(body), editedAt: new Date() }
  await db.update(messages).set(changes).where(eq(messages.id, row.id))
  const edited = { ...row, ...changes }
  await notify('message-changed', edited)
  return renderOne(edited, member.joinedSeq)
})

export const deleteMessage = exclusive(async (user: User, messageId: string) => {
  const { row } = await ownMessage(user.id, messageId)
  if (row.deletedAt) return
  const changes = { body: '', deletedAt: new Date() }
  await db.update(messages).set(changes).where(eq(messages.id, row.id))
  await notify('message-changed', { ...row, ...changes })
})
