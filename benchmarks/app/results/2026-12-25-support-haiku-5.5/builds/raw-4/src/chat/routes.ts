import { Router, type Request } from 'express'
import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { db } from '../db'
import { conversationMembers, conversations, messages, users } from '../db/schema'
import { requireUser } from '../auth/session'
import {
  HttpError,
  MESSAGE_MAX,
  TITLE_MAX,
  badRequest,
  charCount,
  isTeamEmail,
  normalizeEmail,
  isValidEmail,
  redactCards,
} from '../rules'
import { openStream, sendToUsers } from './events'

type Conversation = typeof conversations.$inferSelect
type Membership = typeof conversationMembers.$inferSelect
type Message = typeof messages.$inferSelect

const PAGE_SIZE = 50
const CLIENT_ID = /^[A-Za-z0-9]{1,64}$/

type Body = Record<string, unknown>
const bodyOf = (req: Request): Body => (req.body ?? {}) as Body

function parseId(raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) > Number.MAX_SAFE_INTEGER) {
    throw new HttpError(404, 'not found')
  }
  return Number(raw)
}

function validateMessageText(value: unknown): string {
  if (typeof value !== 'string' || charCount(value) < 1 || charCount(value) > MESSAGE_MAX) {
    badRequest(`message must be 1 to ${MESSAGE_MAX} characters`)
  }
  return redactCards(value)
}

function isUniqueError(err: unknown): boolean {
  return String(err).includes('UNIQUE constraint failed')
}

/** Membership check. Non-members get 404 so the existence of a chat is not revealed. */
async function requireMember(
  conversationId: number,
  userId: number,
): Promise<{ conv: Conversation; member: Membership }> {
  const [row] = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversations)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, conversations.id),
        eq(conversationMembers.userId, userId),
      ),
    )
    .where(eq(conversations.id, conversationId))
    .limit(1)
  if (!row) throw new HttpError(404, 'not found')
  return row
}

async function memberIds(conversationId: number): Promise<number[]> {
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId))
  return rows.map((r) => r.userId)
}

const iso = (ms: number) => new Date(ms).toISOString()
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms))

/** Turns message rows into the API shape, looking up reply targets in one query. */
async function serializeMessages(rows: Message[]) {
  const replyIds = [...new Set(rows.flatMap((r) => (r.replyToId === null ? [] : [r.replyToId])))]
  const replyRows = replyIds.length
    ? await db
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(inArray(messages.id, replyIds))
    : []
  const replyBodies = new Map(replyRows.map((r) => [r.id, r.body]))
  return rows.map((m) => ({
    id: m.id,
    conversationId: m.conversationId,
    seq: m.seq,
    senderId: m.senderId,
    body: m.body,
    clientId: m.clientId,
    replyTo:
      m.replyToId === null
        ? null
        : { id: m.replyToId, body: replyBodies.get(m.replyToId) ?? '' },
    createdAt: iso(m.createdAt),
    editedAt: isoOrNull(m.editedAt),
    deletedAt: isoOrNull(m.deletedAt),
  }))
}

async function serializeOne(row: Message) {
  const [json] = await serializeMessages([row])
  return json!
}

async function conversationView(conv: Conversation, member: Membership, me: number) {
  const [members, last, [unread]] = await Promise.all([
    db
      .select({ userId: conversationMembers.userId, name: users.name })
      .from(conversationMembers)
      .innerJoin(users, eq(users.id, conversationMembers.userId))
      .where(eq(conversationMembers.conversationId, conv.id))
      .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId)),
    db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, member.joinSeq)))
      .orderBy(desc(messages.seq))
      .limit(1),
    db
      .select({ n: count() })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conv.id),
          gt(messages.seq, member.lastReadSeq),
          ne(messages.senderId, me),
          isNull(messages.deletedAt),
        ),
      ),
  ])
  const [lastMessage] = last.length ? await serializeMessages(last) : [null]
  return {
    id: conv.id,
    kind: conv.kind,
    // Direct chats have no title; the members list names the other person.
    title: conv.kind === 'direct' ? null : conv.title,
    ownerId: conv.ownerId,
    members,
    unread: Number(unread?.n ?? 0),
    lastMessage: lastMessage ?? null,
  }
}

/** Tells every current member that a conversation's membership or details changed. */
async function notifyConversation(conversationId: number, extraUserIds: number[] = []) {
  const ids = [...(await memberIds(conversationId)), ...extraUserIds]
  sendToUsers(ids, { type: 'conversation', conversationId })
}

export const chatRouter = Router()

chatRouter.use(requireUser)

// ---- Conversations ----

chatRouter.post('/conversations', async (req, res) => {
  const me = req.user!
  const body = bodyOf(req)

  const raw = body['emails']
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((e) => typeof e !== 'string')) {
    badRequest('emails must be a non-empty list of addresses')
  }
  const emails = [...new Set((raw as string[]).map(normalizeEmail))].filter(
    (e) => e !== me.email,
  )
  if (emails.length === 0) badRequest('add at least one other person')
  if (emails.some((e) => !isValidEmail(e))) badRequest('invalid email address')

  let title: string | null = null
  const rawTitle = body['title']
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== 'string') badRequest('title must be text')
    title = rawTitle.trim() || null
    if (title !== null && charCount(title) > TITLE_MAX) {
      badRequest(`title must be at most ${TITLE_MAX} characters`)
    }
  }

  const isGroup = emails.length > 1 || title !== null
  if (isGroup && title === null) badRequest('a group needs a title')

  const targets = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, emails))
  if (targets.length !== emails.length) badRequest('everyone must have an account')

  // Rule 4: guests can only start chats with team members.
  if (!me.isTeam && targets.some((t) => !isTeamEmail(t.email))) {
    throw new HttpError(403, 'guests can only chat with team members')
  }

  const memberIdList = [me.id, ...targets.map((t) => t.id)]

  if (!isGroup) {
    const target = targets[0]!
    const mine = db
      .select({ id: conversationMembers.conversationId })
      .from(conversationMembers)
      .where(eq(conversationMembers.userId, me.id))
    const theirs = db
      .select({ id: conversationMembers.conversationId })
      .from(conversationMembers)
      .where(eq(conversationMembers.userId, target.id))
    const [existing] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.kind, 'direct'),
          inArray(conversations.id, mine),
          inArray(conversations.id, theirs),
        ),
      )
      .limit(1)
    if (existing) {
      const { conv, member } = await requireMember(existing.id, me.id)
      res.json({ conversation: await conversationView(conv, member, me.id) })
      return
    }
  }

  const conv = await db.transaction(async (tx) => {
    const now = Date.now()
    const [created] = await tx
      .insert(conversations)
      .values({
        kind: isGroup ? 'group' : 'direct',
        title,
        ownerId: isGroup ? me.id : null,
        lastActivityAt: now,
        createdAt: now,
      })
      .returning()
    await tx.insert(conversationMembers).values(
      memberIdList.map((userId) => ({
        conversationId: created!.id,
        userId,
        joinSeq: 0,
        lastReadSeq: 0,
        joinedAt: now,
      })),
    )
    return created!
  })

  await notifyConversation(conv.id)
  const { member } = await requireMember(conv.id, me.id)
  res.status(201).json({ conversation: await conversationView(conv, member, me.id) })
})

chatRouter.get('/conversations', async (req, res) => {
  const me = req.user!
  const rows = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(eq(conversationMembers.userId, me.id))
    .orderBy(desc(conversations.lastActivityAt), desc(conversations.id))
  res.json({
    conversations: await Promise.all(rows.map((r) => conversationView(r.conv, r.member, me.id))),
  })
})

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = req.user!
  const conversationId = parseId(req.params['id']!)
  const { conv } = await requireMember(conversationId, me.id)
  if (conv.kind !== 'group') badRequest('only groups have members to add')
  if (conv.ownerId !== me.id) throw new HttpError(403, 'only the owner can add people')

  const rawEmail = bodyOf(req)['email']
  const email = normalizeEmail(typeof rawEmail === 'string' ? rawEmail : '')
  if (!isValidEmail(email)) badRequest('invalid email address')
  const [target] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  if (!target) badRequest('everyone must have an account')
  if (!me.isTeam && !isTeamEmail(target.email)) {
    throw new HttpError(403, 'guests can only add team members')
  }

  const [already] = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, target.id),
      ),
    )
    .limit(1)
  if (already) throw new HttpError(409, 'already a member')

  // Joins see messages from now on, not older ones.
  const now = Date.now()
  await db.insert(conversationMembers).values({
    conversationId,
    userId: target.id,
    joinSeq: conv.lastSeq,
    lastReadSeq: conv.lastSeq,
    joinedAt: now,
  })
  await notifyConversation(conversationId)
  res.json({ ok: true })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = req.user!
  const conversationId = parseId(req.params['id']!)
  const targetId = parseId(req.params['userId']!)
  const { conv } = await requireMember(conversationId, me.id)
  if (conv.kind !== 'group') badRequest('one-to-one chats cannot be left')

  const leaving = targetId === me.id
  if (!leaving && conv.ownerId !== me.id) {
    throw new HttpError(403, 'only the owner can remove people')
  }

  const [target] = await db
    .select()
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, targetId),
      ),
    )
    .limit(1)
  if (!target) throw new HttpError(404, 'not a member')

  // Tell the removed person too, before their membership is gone.
  await notifyConversation(conversationId, [targetId])
  await db.transaction(async (tx) => {
    await tx
      .delete(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.userId, targetId),
        ),
      )
    // If the owner leaves, the longest-standing member takes over.
    if (conv.ownerId === targetId) {
      const [next] = await tx
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .where(eq(conversationMembers.conversationId, conversationId))
        .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))
        .limit(1)
      await tx
        .update(conversations)
        .set({ ownerId: next?.userId ?? null })
        .where(eq(conversations.id, conversationId))
    }
  })
  res.json({ ok: true })
})

// ---- Messages ----

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const me = req.user!
  const conversationId = parseId(req.params['id']!)
  const { member } = await requireMember(conversationId, me.id)

  const beforeRaw = req.query['before']
  let before: number | null = null
  if (beforeRaw !== undefined) {
    if (typeof beforeRaw !== 'string' || !/^\d+$/.test(beforeRaw)) badRequest('before must be a number')
    before = Number(beforeRaw)
  }

  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gt(messages.seq, member.joinSeq),
        before === null ? undefined : lt(messages.seq, before),
      ),
    )
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)
  res.json({ messages: await serializeMessages(rows.reverse()) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = req.user!
  const conversationId = parseId(req.params['id']!)
  const { member } = await requireMember(conversationId, me.id)
  const body = bodyOf(req)

  const text = validateMessageText(body['body'])
  const clientId = body['clientId']
  if (typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) {
    badRequest('clientId must be 1 to 64 letters and digits')
  }

  let replyToId: number | null = null
  const replyRaw = body['replyTo']
  if (replyRaw !== undefined && replyRaw !== null) {
    const parsed =
      typeof replyRaw === 'number' ? replyRaw : typeof replyRaw === 'string' && /^\d+$/.test(replyRaw) ? Number(replyRaw) : NaN
    if (!Number.isSafeInteger(parsed)) badRequest('replyTo must be a message id')
    const [target] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, parsed),
          eq(messages.conversationId, conversationId),
          gt(messages.seq, member.joinSeq),
        ),
      )
      .limit(1)
    if (!target) badRequest('replyTo is not a message in this conversation')
    replyToId = target.id
  }

  // A retry after a lost connection sends the same clientId: return the message already stored.
  const findExisting = async () => {
    const [row] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.senderId, me.id),
          eq(messages.clientId, clientId),
        ),
      )
      .limit(1)
    return row ?? null
  }

  const existing = await findExisting()
  if (existing) {
    res.status(200).json({ message: await serializeOne(existing) })
    return
  }

  let row: Message
  try {
    const now = Date.now()
    row = await db.transaction(async (tx) => {
      const [bumped] = await tx
        .update(conversations)
        .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: now })
        .where(eq(conversations.id, conversationId))
        .returning({ lastSeq: conversations.lastSeq })
      const [inserted] = await tx
        .insert(messages)
        .values({
          conversationId,
          seq: bumped!.lastSeq,
          senderId: me.id,
          body: text,
          replyToId,
          clientId,
          createdAt: now,
        })
        .returning()
      return inserted!
    })
  } catch (err) {
    if (!isUniqueError(err)) throw err
    const raced = await findExisting()
    if (!raced) throw err
    res.status(200).json({ message: await serializeOne(raced) })
    return
  }
  const json = await serializeOne(row)
  sendToUsers(await memberIds(conversationId), { type: 'message', message: json })
  res.status(201).json({ message: json })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const me = req.user!
  const conversationId = parseId(req.params['id']!)
  const { conv } = await requireMember(conversationId, me.id)
  const seq = bodyOf(req)['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    badRequest('seq must be a whole number')
  }
  const upTo = Math.min(seq, conv.lastSeq)
  await db
    .update(conversationMembers)
    .set({ lastReadSeq: sql`max(${conversationMembers.lastReadSeq}, ${upTo})` })
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, me.id),
      ),
    )
  res.json({ ok: true })
})

/** Sender-only edit of the text of a message. */
async function loadOwnMessage(messageId: number, userId: number): Promise<Message> {
  const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1)
  if (!row) throw new HttpError(404, 'not found')
  await requireMember(row.conversationId, userId)
  if (row.senderId !== userId) throw new HttpError(403, 'you can only change your own messages')
  return row
}

chatRouter.patch('/messages/:id', async (req, res) => {
  const me = req.user!
  const messageId = parseId(req.params['id']!)
  const text = validateMessageText(bodyOf(req)['body'])
  const current = await loadOwnMessage(messageId, me.id)
  if (current.deletedAt !== null) badRequest('this message was deleted')

  const [updated] = await db
    .update(messages)
    .set({ body: text, editedAt: Date.now() })
    .where(eq(messages.id, messageId))
    .returning()
  const json = await serializeOne(updated!)
  sendToUsers(await memberIds(current.conversationId), { type: 'message-changed', message: json })
  res.json({ message: json })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const me = req.user!
  const messageId = parseId(req.params['id']!)
  const current = await loadOwnMessage(messageId, me.id)
  if (current.deletedAt !== null) {
    res.json({ message: await serializeOne(current) })
    return
  }

  const [updated] = await db
    .update(messages)
    .set({ body: '', deletedAt: Date.now() })
    .where(eq(messages.id, messageId))
    .returning()
  const json = await serializeOne(updated!)
  sendToUsers(await memberIds(current.conversationId), { type: 'message-changed', message: json })
  res.json({ message: json })
})

// ---- Events ----

chatRouter.get('/events', (req, res) => {
  openStream(req, res, req.user!.id)
})
