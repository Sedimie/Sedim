import { Router, type Request, type Response } from 'express'
import { and, asc, desc, eq, gt, inArray, lt, ne, sql, type SQL } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { db, isUniqueViolation } from './db'
import { conversationMembers, conversations, messages, users } from './db/schema'
import { isTeamEmail, parseEmail, requireUser } from './auth'
import { publish, subscribe, unsubscribe } from './events'
import { redactCards } from './redact'

const MAX_BODY = 1000
const MAX_TITLE = 100
const PAGE = 50

type ConversationRow = typeof conversations.$inferSelect
type MemberRow = typeof conversationMembers.$inferSelect
type MessageRow = typeof messages.$inferSelect

export interface MessageView {
  id: string
  conversationId: string
  seq: number
  senderId: string
  body: string
  replyTo: { id: string; body: string } | null
  createdAt: string
  editedAt: string | null
  deletedAt: string | null
}

const nowIso = () => new Date().toISOString()

const fail = (res: Response, status: number, error: string): void => {
  res.status(status).json({ error })
}

/** Validates and cleans a message body. Returns null when it is not allowed. */
function cleanBody(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > MAX_BODY) return null
  const redacted = redactCards(raw)
  return redacted.length <= MAX_BODY ? redacted : null
}

async function findMembership(
  conversationId: string,
  userId: string,
): Promise<{ conv: ConversationRow; member: MemberRow } | null> {
  const [row] = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
      ),
    )
    .limit(1)
  return row ?? null
}

async function memberIds(conversationId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId))
  return rows.map((r) => r.userId)
}

async function messageView(row: MessageRow): Promise<MessageView> {
  let replyTo: { id: string; body: string } | null = null
  if (row.replyToId) {
    const [target] = await db
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(eq(messages.id, row.replyToId))
      .limit(1)
    replyTo = target ?? null
  }
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    body: row.body,
    replyTo,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deletedAt: row.deletedAt,
  }
}

async function conversationView(conv: ConversationRow, member: MemberRow) {
  const members = await db
    .select({ userId: users.id, name: users.name })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(eq(conversationMembers.conversationId, conv.id))

  // Unread: messages after both the join point and the last read mark, sent by someone else.
  const threshold = Math.max(member.joinedAfterSeq, member.lastReadSeq)
  const [unreadRow] = await db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        gt(messages.seq, threshold),
        ne(messages.senderId, member.userId),
      ),
    )

  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, member.joinedAfterSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)

  return {
    id: conv.id,
    title: conv.isGroup ? conv.title : null,
    members,
    unread: Number(unreadRow?.n ?? 0),
    lastMessage: last ? await messageView(last) : null,
  }
}

/** An existing one-to-one conversation between two users, if there is one. */
async function findDirectConversation(a: string, b: string): Promise<ConversationRow | null> {
  const aRows = await db
    .select({ id: conversationMembers.conversationId })
    .from(conversationMembers)
    .where(eq(conversationMembers.userId, a))
  const bRows = await db
    .select({ id: conversationMembers.conversationId })
    .from(conversationMembers)
    .where(eq(conversationMembers.userId, b))
  const bSet = new Set(bRows.map((r) => r.id))
  const common = aRows.map((r) => r.id).filter((id) => bSet.has(id))
  if (common.length === 0) return null
  const [conv] = await db
    .select()
    .from(conversations)
    .where(and(inArray(conversations.id, common), eq(conversations.isGroup, false)))
    .limit(1)
  return conv ?? null
}

async function findByClientId(conversationId: string, senderId: string, clientId: string) {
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

/**
 * Loads a message that the current user sent and may still see.
 * Sends the error response and returns null when that is not the case.
 */
async function loadOwnMessage(req: Request<{ id: string }>, res: Response): Promise<MessageRow | null> {
  const me = req.user!
  const [row] = await db.select().from(messages).where(eq(messages.id, req.params.id)).limit(1)
  const ctx = row ? await findMembership(row.conversationId, me.id) : null
  if (!row || !ctx || row.seq <= ctx.member.joinedAfterSeq) {
    fail(res, 404, 'Message not found')
    return null
  }
  if (row.senderId !== me.id) {
    fail(res, 403, 'You can only change your own messages')
    return null
  }
  return row
}

export const chatRouter = Router()
chatRouter.use(requireUser)

// ---- Conversations ----

chatRouter.post('/conversations', async (req, res) => {
  const me = req.user!
  const { emails, title } = req.body ?? {}
  if (!Array.isArray(emails) || emails.length === 0) return fail(res, 400, 'emails must be a non-empty list')

  const parsed = emails.map(parseEmail)
  if (parsed.some((e) => e === null)) return fail(res, 400, 'Invalid email')
  const others = [...new Set(parsed.filter((e): e is string => e !== null))].filter((e) => e !== me.email)
  if (others.length === 0) return fail(res, 400, 'Choose at least one other person')

  let groupTitle: string | undefined
  if (title !== undefined && title !== null) {
    if (typeof title !== 'string') return fail(res, 400, 'title must be a string')
    const t = title.trim()
    if (t.length > MAX_TITLE) return fail(res, 400, `Title must be at most ${MAX_TITLE} characters`)
    if (t.length > 0) groupTitle = t
  }
  // One other person without a title is a one-to-one chat. Anything else is a group.
  const isGroup = groupTitle !== undefined || others.length > 1
  if (isGroup && groupTitle === undefined) return fail(res, 400, 'A group needs a title')

  const targets = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, others))
  if (targets.length !== others.length) return fail(res, 400, 'Unknown user')
  if (!me.isTeam && targets.some((t) => !isTeamEmail(t.email))) {
    return fail(res, 403, 'Guests can only start chats with team members')
  }

  if (!isGroup) {
    const existing = await findDirectConversation(me.id, targets[0]!.id)
    if (existing) {
      const member = await findMembership(existing.id, me.id)
      if (member) {
        res.json({ conversation: await conversationView(existing, member.member) })
        return
      }
    }
  }

  const id = randomUUID()
  const now = nowIso()
  const participantIds = [me.id, ...targets.map((t) => t.id)]
  const conv: ConversationRow = {
    id,
    title: isGroup ? (groupTitle ?? null) : null,
    isGroup,
    ownerId: isGroup ? me.id : null,
    lastSeq: 0,
    lastActivityAt: now,
    createdAt: now,
  }
  await db.transaction(async (tx) => {
    await tx.insert(conversations).values(conv)
    await tx.insert(conversationMembers).values(
      participantIds.map((userId) => ({
        conversationId: id,
        userId,
        joinedAfterSeq: 0,
        lastReadSeq: 0,
        joinedAt: now,
      })),
    )
  })

  publish(participantIds, { type: 'conversations-changed' })
  const member: MemberRow = { conversationId: id, userId: me.id, joinedAfterSeq: 0, lastReadSeq: 0, joinedAt: now }
  res.status(201).json({ conversation: await conversationView(conv, member) })
})

chatRouter.get('/conversations', async (req, res) => {
  const me = req.user!
  const memberRows = await db
    .select()
    .from(conversationMembers)
    .where(eq(conversationMembers.userId, me.id))
  if (memberRows.length === 0) return void res.json({ conversations: [] })

  const convRows = await db
    .select()
    .from(conversations)
    .where(inArray(conversations.id, memberRows.map((m) => m.conversationId)))
    .orderBy(desc(conversations.lastActivityAt))
  const memberOf = new Map(memberRows.map((m) => [m.conversationId, m]))
  const views = await Promise.all(convRows.map((c) => conversationView(c, memberOf.get(c.id)!)))
  res.json({ conversations: views })
})

// ---- Messages ----

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const ctx = await findMembership(req.params['id']!, req.user!.id)
  if (!ctx) return fail(res, 404, 'Conversation not found')

  const raw = req.query['before']
  if (raw !== undefined && (typeof raw !== 'string' || !/^\d+$/.test(raw))) {
    return fail(res, 400, 'before must be a sequence number')
  }
  const conds: SQL[] = [eq(messages.conversationId, ctx.conv.id), gt(messages.seq, ctx.member.joinedAfterSeq)]
  if (typeof raw === 'string') conds.push(lt(messages.seq, Number(raw)))

  const rows = await db
    .select()
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.seq))
    .limit(PAGE)
  res.json({ messages: await Promise.all(rows.reverse().map((r) => messageView(r))) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = req.user!
  const convId = req.params['id']!
  const ctx = await findMembership(convId, me.id)
  if (!ctx) return fail(res, 404, 'Conversation not found')

  const { body, clientId, replyTo } = req.body ?? {}
  const text = cleanBody(body)
  if (text === null) return fail(res, 400, `Message must be 1 to ${MAX_BODY} characters`)
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    return fail(res, 400, 'clientId must be 1 to 64 letters or digits')
  }
  if (replyTo !== undefined && replyTo !== null && typeof replyTo !== 'string') {
    return fail(res, 400, 'replyTo must be a message id')
  }

  // A retry after a lost connection gets the message it already created.
  const existing = await findByClientId(convId, me.id, clientId)
  if (existing) return void res.json({ message: await messageView(existing) })

  let replyToId: string | null = null
  if (typeof replyTo === 'string') {
    const [target] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, replyTo),
          eq(messages.conversationId, convId),
          gt(messages.seq, ctx.member.joinedAfterSeq),
        ),
      )
      .limit(1)
    if (!target) return fail(res, 400, 'replyTo is not a message in this conversation')
    replyToId = target.id
  }

  const now = nowIso()
  let row: MessageRow
  try {
    row = await db.transaction(async (tx) => {
      const [c] = await tx
        .update(conversations)
        .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: now })
        .where(eq(conversations.id, convId))
        .returning({ seq: conversations.lastSeq })
      const created: MessageRow = {
        id: randomUUID(),
        conversationId: convId,
        seq: c.seq,
        senderId: me.id,
        clientId,
        body: text,
        replyToId,
        createdAt: now,
        editedAt: null,
        deletedAt: null,
      }
      await tx.insert(messages).values(created)
      await tx
        .update(conversationMembers)
        .set({ lastReadSeq: c.seq })
        .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, me.id)))
      return created
    })
  } catch (err) {
    // A concurrent retry with the same clientId won the race.
    const dup = await findByClientId(convId, me.id, clientId)
    if (dup && isUniqueViolation(err)) return void res.json({ message: await messageView(dup) })
    throw err
  }

  const view = await messageView(row)
  publish(await memberIds(convId), { type: 'message', message: view })
  res.status(201).json({ message: view })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const ctx = await findMembership(req.params['id']!, req.user!.id)
  if (!ctx) return fail(res, 404, 'Conversation not found')
  const seq = req.body?.seq
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) return fail(res, 400, 'seq must be a number')

  const upTo = Math.min(seq, ctx.conv.lastSeq)
  if (upTo > ctx.member.lastReadSeq) {
    await db
      .update(conversationMembers)
      .set({ lastReadSeq: upTo })
      .where(
        and(
          eq(conversationMembers.conversationId, ctx.conv.id),
          eq(conversationMembers.userId, ctx.member.userId),
        ),
      )
  }
  res.json({ ok: true })
})

// ---- Group membership ----

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = req.user!
  const convId = req.params['id']!
  const ctx = await findMembership(convId, me.id)
  if (!ctx) return fail(res, 404, 'Conversation not found')
  if (!ctx.conv.isGroup) return fail(res, 400, 'Only groups have members to add')
  if (ctx.conv.ownerId !== me.id) return fail(res, 403, 'Only the owner can add people')

  const email = parseEmail(req.body?.email)
  if (!email) return fail(res, 400, 'Invalid email')
  const [target] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.email, email)).limit(1)
  if (!target) return fail(res, 400, 'Unknown user')
  if (!me.isTeam && !isTeamEmail(target.email)) return fail(res, 403, 'Guests can only add team members')

  const [already] = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, target.id)))
    .limit(1)
  if (already) return fail(res, 409, 'Already a member')

  // The new member sees messages from now on, not older ones.
  const [fresh] = await db
    .select({ lastSeq: conversations.lastSeq })
    .from(conversations)
    .where(eq(conversations.id, convId))
    .limit(1)
  const seqNow = fresh?.lastSeq ?? 0
  await db.insert(conversationMembers).values({
    conversationId: convId,
    userId: target.id,
    joinedAfterSeq: seqNow,
    lastReadSeq: seqNow,
    joinedAt: nowIso(),
  })

  publish(await memberIds(convId), { type: 'conversations-changed' })
  res.status(201).json({ ok: true })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = req.user!
  const convId = req.params['id']!
  const targetId = req.params['userId']!
  const ctx = await findMembership(convId, me.id)
  if (!ctx) return fail(res, 404, 'Conversation not found')
  if (!ctx.conv.isGroup) return fail(res, 400, 'Cannot leave or remove people from a one-to-one chat')

  const leaving = targetId === me.id
  if (!leaving && ctx.conv.ownerId !== me.id) return fail(res, 403, 'Only the owner can remove people')

  const [target] = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, targetId)))
    .limit(1)
  if (!target) return fail(res, 404, 'Not a member')

  const audience = await memberIds(convId)
  await db
    .delete(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, targetId)))

  // If the owner leaves, the oldest remaining member becomes the owner.
  if (ctx.conv.ownerId === targetId) {
    const [next] = await db
      .select({ userId: conversationMembers.userId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, convId))
      .orderBy(asc(conversationMembers.joinedAt))
      .limit(1)
    await db.update(conversations).set({ ownerId: next?.userId ?? null }).where(eq(conversations.id, convId))
  }

  publish(audience, { type: 'conversations-changed' })
  res.json({ ok: true })
})

// ---- Editing and deleting ----

chatRouter.patch('/messages/:id', async (req, res) => {
  const row = await loadOwnMessage(req, res)
  if (!row) return
  if (row.deletedAt) return fail(res, 400, 'Message was deleted')
  const text = cleanBody(req.body?.body)
  if (text === null) return fail(res, 400, `Message must be 1 to ${MAX_BODY} characters`)

  const editedAt = nowIso()
  await db.update(messages).set({ body: text, editedAt }).where(eq(messages.id, row.id))
  const view = await messageView({ ...row, body: text, editedAt })
  publish(await memberIds(row.conversationId), { type: 'message-changed', message: view })
  res.json({ message: view })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const row = await loadOwnMessage(req, res)
  if (!row) return
  const deletedAt = row.deletedAt ?? nowIso()
  if (!row.deletedAt) {
    await db.update(messages).set({ body: '', deletedAt }).where(eq(messages.id, row.id))
  }
  const view = await messageView({ ...row, body: '', deletedAt })
  publish(await memberIds(row.conversationId), { type: 'message-changed', message: view })
  res.json({ message: view })
})

// ---- Live events ----

chatRouter.get('/events', (req, res) => {
  const userId = req.user!.id
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(': connected\n\n')
  subscribe(userId, res)
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(ping)
    unsubscribe(userId, res)
  })
})
