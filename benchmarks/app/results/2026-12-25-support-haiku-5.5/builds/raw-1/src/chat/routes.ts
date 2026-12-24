import { Router, type Response } from 'express'
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { db } from '../db'
import { conversationMembers, conversations, messages, users } from '../db/schema'
import { authOf, requireUser, type Found } from '../auth/session'
import { fail, isUniqueViolation, normalizeEmail } from '../http'
import { isTeamEmail } from '../team'
import { redactCards } from './redact'
import { publish, subscribe } from './events'

type ConversationRow = typeof conversations.$inferSelect
type MessageRow = typeof messages.$inferSelect
type Me = Found['user']

export const chatRouter = Router()
chatRouter.use(requireUser)

function me(res: Response): Me {
  return authOf(res).user
}

async function getConversation(id: string): Promise<ConversationRow | null> {
  const [row] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1)
  return row ?? null
}

/** The user's membership if they are still in the conversation, otherwise null. */
async function activeMembership(conversationId: string, userId: string) {
  const [row] = await db
    .select()
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
        isNull(conversationMembers.leftAt),
      ),
    )
    .limit(1)
  return row ?? null
}

async function activeMembers(conversationId: string) {
  return db
    .select({
      userId: conversationMembers.userId,
      name: users.name,
      joinedSeq: conversationMembers.joinedSeq,
      joinedAt: conversationMembers.joinedAt,
    })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(and(eq(conversationMembers.conversationId, conversationId), isNull(conversationMembers.leftAt)))
    .orderBy(asc(conversationMembers.joinedAt))
}

/** Message as one viewer sees it. The reply preview is hidden when the viewer cannot see the target. */
async function viewMessages(rows: MessageRow[], viewerJoinedSeq: number) {
  const replyIds = [...new Set(rows.map((r) => r.replyToId).filter((x): x is string => x !== null))]
  const replies = replyIds.length
    ? await db.select().from(messages).where(inArray(messages.id, replyIds))
    : []
  const replyById = new Map(replies.map((r) => [r.id, r]))

  return rows.map((row) => {
    const target = row.replyToId ? replyById.get(row.replyToId) : undefined
    const visible =
      target !== undefined && target.conversationId === row.conversationId && target.seq > viewerJoinedSeq
    return {
      id: row.id,
      conversationId: row.conversationId,
      seq: row.seq,
      senderId: row.senderId,
      body: row.body,
      replyTo: visible ? { id: target.id, body: target.body } : null,
      createdAt: row.createdAt,
      editedAt: row.editedAt,
      deletedAt: row.deletedAt,
    }
  })
}

async function summarize(conv: ConversationRow, meId: string) {
  const [mine] = await db
    .select()
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.userId, meId)))
    .limit(1)
  const joinedSeq = mine?.joinedSeq ?? 0
  const lastRead = mine?.lastReadSeq ?? 0

  const members = await activeMembers(conv.id)
  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, joinedSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)
  const [counted] = await db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        gt(messages.seq, Math.max(joinedSeq, lastRead)),
        ne(messages.senderId, meId),
      ),
    )

  return {
    id: conv.id,
    title: conv.title,
    isGroup: conv.isGroup,
    ownerId: conv.ownerId,
    members: members.map((m) => ({ userId: m.userId, name: m.name })),
    unread: Number(counted?.n ?? 0),
    lastMessage: last ? (await viewMessages([last], joinedSeq))[0]! : null,
    lastActivityAt: conv.lastActivityAt,
  }
}

async function broadcastMessage(row: MessageRow, type: 'message' | 'message-changed') {
  for (const member of await activeMembers(row.conversationId)) {
    if (row.seq <= member.joinedSeq) continue // added later: this message is not theirs
    const [message] = await viewMessages([row], member.joinedSeq)
    publish(member.userId, { type, message })
  }
}

async function broadcastConversation(conversationId: string, alsoNotify: string[]) {
  const ids = new Set([...alsoNotify, ...(await activeMembers(conversationId)).map((m) => m.userId)])
  for (const id of ids) publish(id, { type: 'conversation-updated', conversationId })
}

/** Trimmed-length check on the raw text, then the stored text after card numbers are removed. */
function cleanBody(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || [...value].length > 1000) return null
  const stored = redactCards(value)
  return [...stored].length <= 1000 ? stored : null
}

async function findOrCreateDirect(aId: string, bId: string): Promise<ConversationRow> {
  const key = [aId, bId].sort().join(':')
  const [existing] = await db.select().from(conversations).where(eq(conversations.directKey, key)).limit(1)
  if (existing) {
    // Both people keep their history; a leaver comes back when they start the chat again.
    for (const userId of [aId, bId]) {
      await db
        .update(conversationMembers)
        .set({ leftAt: null })
        .where(and(eq(conversationMembers.conversationId, existing.id), eq(conversationMembers.userId, userId)))
    }
    return existing
  }

  const id = randomUUID()
  const now = new Date()
  try {
    await db.insert(conversations).values({
      id,
      title: null,
      isGroup: false,
      ownerId: null,
      directKey: key,
      lastSeq: 0,
      createdAt: now,
      lastActivityAt: now,
    })
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    const [again] = await db.select().from(conversations).where(eq(conversations.directKey, key)).limit(1)
    if (again) return again
    throw err
  }
  await db.insert(conversationMembers).values([aId, bId].map((userId) => ({
    conversationId: id,
    userId,
    joinedSeq: 0,
    lastReadSeq: 0,
    joinedAt: now,
  })))
  return (await getConversation(id))!
}

chatRouter.post('/conversations', async (req, res) => {
  const user = me(res)
  const body = req.body ?? {}
  if (!Array.isArray(body.emails) || body.emails.length === 0 || body.emails.length > 100) {
    return fail(res, 400, 'emails must be a list of 1 to 100 addresses')
  }

  const emails = new Set<string>()
  for (const raw of body.emails) {
    const email = normalizeEmail(raw)
    if (!email) return fail(res, 400, 'Invalid email in emails')
    if (email !== user.email) emails.add(email)
  }
  if (emails.size === 0) return fail(res, 400, 'Add at least one other person')

  let title: string | null = null
  if (body.title !== undefined && body.title !== null) {
    if (typeof body.title !== 'string') return fail(res, 400, 'title must be text')
    const trimmed = body.title.trim()
    if ([...trimmed].length > 100) return fail(res, 400, 'title is at most 100 characters')
    if (trimmed.length > 0) title = trimmed
  }

  const direct = emails.size === 1 && title === null
  if (!direct && title === null) return fail(res, 400, 'A group needs a title')

  const targets = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, [...emails]))
  if (targets.length !== emails.size) return fail(res, 404, 'No account for one of those emails')
  if (!isTeamEmail(user.email) && targets.some((t) => !isTeamEmail(t.email))) {
    return fail(res, 403, 'Guests can only chat with team members')
  }

  if (direct) {
    const conv = await findOrCreateDirect(user.id, targets[0]!.id)
    res.status(201).json({ conversation: await summarize(conv, user.id) })
    return
  }

  const id = randomUUID()
  const now = new Date()
  await db.insert(conversations).values({
    id,
    title,
    isGroup: true,
    ownerId: user.id,
    directKey: null,
    lastSeq: 0,
    createdAt: now,
    lastActivityAt: now,
  })
  // The creator joins first, then people in the order they were listed. Ownership passes in this order.
  const memberIds = [user.id, ...[...emails].map((e) => targets.find((t) => t.email === e)!.id)]
  await db.insert(conversationMembers).values(memberIds.map((userId, i) => ({
    conversationId: id,
    userId,
    joinedSeq: 0,
    lastReadSeq: 0,
    joinedAt: new Date(now.getTime() + i),
  })))
  res.status(201).json({ conversation: await summarize((await getConversation(id))!, user.id) })
})

chatRouter.get('/conversations', async (_req, res) => {
  const user = me(res)
  const rows = await db
    .select({ conv: conversations })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.userId, user.id), isNull(conversationMembers.leftAt)))
    .orderBy(desc(conversations.lastActivityAt))
  res.json({ conversations: await Promise.all(rows.map((r) => summarize(r.conv, user.id))) })
})

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const user = me(res)
  const conversationId = String(req.params['id'])
  const membership = await activeMembership(conversationId, user.id)
  if (!membership) return fail(res, 404, 'No such conversation')

  const beforeParam = req.query['before']
  let where: SQL | undefined = and(
    eq(messages.conversationId, conversationId),
    gt(messages.seq, membership.joinedSeq),
  )
  if (beforeParam !== undefined) {
    if (typeof beforeParam !== 'string' || !/^\d+$/.test(beforeParam)) {
      return fail(res, 400, 'before must be a sequence number')
    }
    where = and(where, lt(messages.seq, Number(beforeParam)))
  }

  const rows = (await db.select().from(messages).where(where).orderBy(desc(messages.seq)).limit(50)).reverse()
  res.json({ messages: await viewMessages(rows, membership.joinedSeq) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const user = me(res)
  const conversationId = String(req.params['id'])
  const membership = await activeMembership(conversationId, user.id)
  if (!membership) return fail(res, 404, 'No such conversation')

  const { body, clientId, replyTo } = req.body ?? {}
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    return fail(res, 400, 'clientId must be 1 to 64 letters or digits')
  }
  const text = cleanBody(body)
  if (text === null) return fail(res, 400, 'A message must be 1 to 1000 characters')

  let replyToId: string | null = null
  if (replyTo !== undefined && replyTo !== null) {
    if (typeof replyTo !== 'string') return fail(res, 400, 'replyTo must be a message id')
    const [target] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, replyTo),
          eq(messages.conversationId, conversationId),
          gt(messages.seq, membership.joinedSeq),
        ),
      )
      .limit(1)
    if (!target) return fail(res, 400, 'replyTo must be a message in this conversation')
    replyToId = target.id
  }

  // A retry with the same clientId returns the message already stored.
  const findDuplicate = async () => {
    const [dup] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.senderId, user.id), eq(messages.clientId, clientId)))
      .limit(1)
    return dup ?? null
  }
  const existing = await findDuplicate()
  if (existing) {
    if (existing.conversationId !== conversationId) return fail(res, 409, 'clientId already used elsewhere')
    res.json({ message: (await viewMessages([existing], membership.joinedSeq))[0] })
    return
  }

  // Take the next sequence number in one statement.
  const [bumped] = await db
    .update(conversations)
    .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: new Date() })
    .where(eq(conversations.id, conversationId))
    .returning({ seq: conversations.lastSeq })

  const row: MessageRow = {
    id: randomUUID(),
    conversationId,
    seq: bumped!.seq,
    senderId: user.id,
    clientId,
    body: text,
    replyToId,
    createdAt: new Date(),
    editedAt: null,
    deletedAt: null,
  }
  try {
    await db.insert(messages).values(row)
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    const again = await findDuplicate()
    if (!again) throw err
    res.json({ message: (await viewMessages([again], membership.joinedSeq))[0] })
    return
  }

  await broadcastMessage(row, 'message')
  res.status(201).json({ message: (await viewMessages([row], membership.joinedSeq))[0] })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const user = me(res)
  const conversationId = String(req.params['id'])
  const membership = await activeMembership(conversationId, user.id)
  if (!membership) return fail(res, 404, 'No such conversation')

  const seq = req.body?.seq
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    return fail(res, 400, 'seq must be a whole number of 0 or more')
  }
  const conv = await getConversation(conversationId)
  const upTo = Math.min(seq, conv?.lastSeq ?? 0)
  await db
    .update(conversationMembers)
    .set({ lastReadSeq: sql`max(${conversationMembers.lastReadSeq}, ${upTo})` })
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, user.id)))
  res.json({ ok: true })
})

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const user = me(res)
  const conversationId = String(req.params['id'])
  const membership = await activeMembership(conversationId, user.id)
  if (!membership) return fail(res, 404, 'No such conversation')
  const conv = await getConversation(conversationId)
  if (!conv) return fail(res, 404, 'No such conversation')
  if (!conv.isGroup) return fail(res, 400, 'Only group chats have members to add')
  if (conv.ownerId !== user.id) return fail(res, 403, 'Only the owner can add people')

  const email = normalizeEmail(req.body?.email)
  if (!email) return fail(res, 400, 'A valid email is required')
  const [target] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!target) return fail(res, 404, 'No account with that email')
  if (!isTeamEmail(user.email) && !isTeamEmail(target.email)) {
    return fail(res, 403, 'Guests can only add team members')
  }

  const [existing] = await db
    .select()
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, target.id)))
    .limit(1)
  if (!existing || existing.leftAt !== null) {
    // Someone added later sees messages from now on, not older ones.
    const now = new Date()
    if (existing) {
      await db
        .update(conversationMembers)
        .set({ leftAt: null, joinedSeq: conv.lastSeq, lastReadSeq: conv.lastSeq, joinedAt: now })
        .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, target.id)))
    } else {
      await db.insert(conversationMembers).values({
        conversationId,
        userId: target.id,
        joinedSeq: conv.lastSeq,
        lastReadSeq: conv.lastSeq,
        joinedAt: now,
      })
    }
  }

  await broadcastConversation(conversationId, [target.id])
  res.json({ conversation: await summarize(conv, user.id) })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const user = me(res)
  const conversationId = String(req.params['id'])
  const targetId = String(req.params['userId'])
  const membership = await activeMembership(conversationId, user.id)
  if (!membership) return fail(res, 404, 'No such conversation')
  const conv = await getConversation(conversationId)
  if (!conv) return fail(res, 404, 'No such conversation')

  const leaving = targetId === user.id
  if (!leaving) {
    if (!conv.isGroup) return fail(res, 403, 'Only a group owner can remove people')
    if (conv.ownerId !== user.id) return fail(res, 403, 'Only the owner can remove people')
  }
  const target = await activeMembership(conversationId, targetId)
  if (!target) return fail(res, 404, 'Not a member')

  await db
    .update(conversationMembers)
    .set({ leftAt: new Date() })
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, targetId)))

  if (conv.ownerId === targetId) {
    // The owner left: the longest-standing remaining member takes over.
    const [next] = await db
      .select({ userId: conversationMembers.userId })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, conversationId), isNull(conversationMembers.leftAt)))
      .orderBy(asc(conversationMembers.joinedAt))
      .limit(1)
    await db
      .update(conversations)
      .set({ ownerId: next?.userId ?? null })
      .where(eq(conversations.id, conversationId))
  }

  await broadcastConversation(conversationId, [targetId])
  res.json({ ok: true })
})

type OwnMessage =
  | { ok: true; row: MessageRow; joinedSeq: number }
  | { ok: false; status: 403 | 404; error: string }

/** The message, if it is in a conversation the user still belongs to and the user sent it. */
async function loadOwnMessage(id: string, userId: string): Promise<OwnMessage> {
  const [row] = await db.select().from(messages).where(eq(messages.id, id)).limit(1)
  if (!row) return { ok: false, status: 404, error: 'No such message' }
  const membership = await activeMembership(row.conversationId, userId)
  if (!membership) return { ok: false, status: 404, error: 'No such message' }
  if (row.senderId !== userId) {
    return { ok: false, status: 403, error: 'You can only change your own messages' }
  }
  return { ok: true, row, joinedSeq: membership.joinedSeq }
}

chatRouter.patch('/messages/:id', async (req, res) => {
  const user = me(res)
  const found = await loadOwnMessage(String(req.params['id']), user.id)
  if (!found.ok) return fail(res, found.status, found.error)
  if (found.row.deletedAt) return fail(res, 400, 'A deleted message cannot be edited')

  const text = cleanBody(req.body?.body)
  if (text === null) return fail(res, 400, 'A message must be 1 to 1000 characters')

  const [updated] = await db
    .update(messages)
    .set({ body: text, editedAt: new Date() })
    .where(eq(messages.id, found.row.id))
    .returning()
  if (!updated) return fail(res, 404, 'No such message')
  await broadcastMessage(updated, 'message-changed')
  res.json({ message: (await viewMessages([updated], found.joinedSeq))[0] })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const user = me(res)
  const found = await loadOwnMessage(String(req.params['id']), user.id)
  if (!found.ok) return fail(res, found.status, found.error)

  let row = found.row
  if (!row.deletedAt) {
    const [updated] = await db
      .update(messages)
      .set({ body: '', deletedAt: new Date() })
      .where(eq(messages.id, row.id))
      .returning()
    if (!updated) return fail(res, 404, 'No such message')
    row = updated
    await broadcastMessage(row, 'message-changed')
  }
  res.json({ message: (await viewMessages([row], found.joinedSeq))[0] })
})

chatRouter.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(': connected\n\n')
  const unsubscribe = subscribe(me(res).id, res)
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
})
