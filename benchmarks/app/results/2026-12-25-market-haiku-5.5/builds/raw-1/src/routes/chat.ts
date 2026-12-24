import { Router } from 'express'
import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../db'
import { conversationMembers, conversations, listings, messages, users } from '../db/schema'
import { requireUser, userIdOf } from '../auth/session'
import { HttpError, bodyOf, idOrNotFound, nowIso, parseId } from '../lib/http'
import * as rules from '../lib/rules'
import { publishMessage, subscribe, unsubscribe } from '../chat/events'
import {
  type ConversationRow,
  type MemberRow,
  type MessageRow,
  conversationView,
  messageView,
  messageViews,
} from '../chat/views'

export const chatRouter = Router()

const PAGE_SIZE = 50

// Every chat route, the event stream included, needs a signed-in user.
chatRouter.use(requireUser)

/** The chat and the caller's membership in it, or 404 when the caller is not a member. */
async function membership(convId: number, userId: number): Promise<{ conv: ConversationRow; member: MemberRow }> {
  const [row] = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, userId)))
    .limit(1)
  if (!row) throw new HttpError(404, 'chat not found')
  return row
}

/**
 * Two people may only get in touch if at least one of them has ever listed something.
 * Applied to a whole set of people, that means at most one of them may be a non-seller.
 */
async function ensureMayTalk(userIds: number[]): Promise<void> {
  const sellers = await db
    .selectDistinct({ sellerId: listings.sellerId })
    .from(listings)
    .where(inArray(listings.sellerId, userIds))
  const sellerIds = new Set(sellers.map((s) => s.sellerId))
  const quiet = userIds.filter((id) => !sellerIds.has(id)).length
  if (quiet > 1) throw new HttpError(403, 'you can only chat with people once one of you has listed something')
}

/** Adds someone to a chat. Does nothing if they are already in it. */
async function ensureMember(convId: number, userId: number, joinSeq: number): Promise<void> {
  await db
    .insert(conversationMembers)
    .values({ conversationId: convId, userId, joinSeq, lastReadSeq: joinSeq, joinedAt: nowIso() })
    .onConflictDoNothing()
}

async function directChatFor(key: string): Promise<ConversationRow | undefined> {
  const [row] = await db.select().from(conversations).where(eq(conversations.directKey, key)).limit(1)
  return row
}

// ---------- conversations ----------

chatRouter.post('/conversations', async (req, res) => {
  const me = userIdOf(res)
  const body = bodyOf(req)

  const rawEmails = body['emails']
  if (!Array.isArray(rawEmails) || rawEmails.length === 0) throw new HttpError(400, 'emails is required')
  const emails = [...new Set(rawEmails.map((e) => rules.normalizeEmail(e)))]

  const [self] = await db.select({ email: users.email }).from(users).where(eq(users.id, me)).limit(1)
  if (self && emails.includes(self.email)) throw new HttpError(400, 'you cannot start a chat with yourself')

  let title: string | null = null
  const rawTitle = body['title']
  if (rawTitle !== undefined && rawTitle !== null) {
    if (typeof rawTitle !== 'string') throw new HttpError(400, 'title must be text')
    title = rules.chatTitle(rawTitle) || null
  }
  const direct = emails.length === 1 && title === null
  if (!direct && title === null) throw new HttpError(400, 'group chats need a title')

  const others = await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.email, emails))
  if (others.length !== emails.length) throw new HttpError(404, 'no account for one of those emails')

  const memberIds = [me, ...others.map((o) => o.id)]
  if (memberIds.length > rules.MAX_GROUP_MEMBERS) {
    throw new HttpError(400, `a chat can have at most ${rules.MAX_GROUP_MEMBERS} people`)
  }
  await ensureMayTalk(memberIds)

  if (direct) {
    const otherId = others[0]!.id
    const key = [me, otherId].sort((a, b) => a - b).join(':')
    const existing = await directChatFor(key)
    if (existing) {
      await ensureMember(existing.id, me, existing.seqCounter)
      const { member } = await membership(existing.id, me)
      res.json({ conversation: await conversationView(existing, member) })
      return
    }

    const now = nowIso()
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(conversations)
        .values({ title: null, directKey: key, ownerId: me, seqCounter: 0, createdAt: now, updatedAt: now })
        .onConflictDoNothing()
        .returning()
      if (!row) return null // another request created it first
      await tx.insert(conversationMembers).values(
        memberIds.map((userId) => ({ conversationId: row.id, userId, joinSeq: 0, lastReadSeq: 0, joinedAt: now })),
      )
      return row
    })
    if (!created) {
      const winner = await directChatFor(key)
      if (!winner) throw new HttpError(500, 'could not create chat')
      await ensureMember(winner.id, me, winner.seqCounter)
      const { member } = await membership(winner.id, me)
      res.json({ conversation: await conversationView(winner, member) })
      return
    }
    const { member } = await membership(created.id, me)
    res.status(201).json({ conversation: await conversationView(created, member) })
    return
  }

  const now = nowIso()
  const [conv] = await db
    .insert(conversations)
    .values({ title, directKey: null, ownerId: me, seqCounter: 0, createdAt: now, updatedAt: now })
    .returning()
  await db.insert(conversationMembers).values(
    memberIds.map((userId) => ({ conversationId: conv!.id, userId, joinSeq: 0, lastReadSeq: 0, joinedAt: now })),
  )
  const { member } = await membership(conv!.id, me)
  res.status(201).json({ conversation: await conversationView(conv!, member) })
})

chatRouter.get('/conversations', async (_req, res) => {
  const me = userIdOf(res)
  const rows = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(eq(conversationMembers.userId, me))
    .orderBy(desc(conversations.updatedAt), desc(conversations.id))
  const views = []
  for (const row of rows) views.push(await conversationView(row.conv, row.member))
  res.json({ conversations: views })
})

// ---------- messages ----------

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const { member } = await membership(idOrNotFound(req.params['id'], 'chat'), userIdOf(res))
  const convId = member.conversationId

  const rawBefore = req.query['before']
  let before: number | undefined
  if (rawBefore !== undefined) {
    const parsed = typeof rawBefore === 'string' ? parseId(rawBefore) : null
    if (parsed === null) throw new HttpError(400, 'before must be a seq number')
    before = parsed
  }

  const conditions = [eq(messages.conversationId, convId), gt(messages.seq, member.joinSeq)]
  if (before !== undefined) conditions.push(lt(messages.seq, before))
  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.seq))
    .limit(PAGE_SIZE)

  res.json({ messages: await messageViews(rows.reverse(), member.joinSeq) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = userIdOf(res)
  const { conv, member } = await membership(idOrNotFound(req.params['id'], 'chat'), me)
  const body = bodyOf(req)

  const clientId = rules.clientId(body['clientId'])
  const text = rules.chatBody(body['body'])
  let replyToId: number | null = null
  if (body['replyTo'] !== undefined && body['replyTo'] !== null) {
    if (typeof body['replyTo'] !== 'number' || !Number.isSafeInteger(body['replyTo'])) {
      throw new HttpError(400, 'replyTo must be a message id')
    }
    replyToId = body['replyTo']
  }

  const outcome = await db.transaction(async (tx) => {
    // Retry of a message already stored: hand back the same one.
    const [existing] = await tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conv.id),
          eq(messages.senderId, me),
          eq(messages.clientId, clientId),
        ),
      )
      .limit(1)
    if (existing) return { row: existing, created: false }

    if (replyToId !== null) {
      const [target] = await tx
        .select()
        .from(messages)
        .where(and(eq(messages.id, replyToId), eq(messages.conversationId, conv.id)))
        .limit(1)
      if (!target || target.seq <= member.joinSeq) {
        throw new HttpError(400, 'replyTo must be a message in this chat')
      }
    }

    // Writes are serialised in SQLite, so this increment cannot hand out the same seq twice.
    const [bumped] = await tx
      .update(conversations)
      .set({ seqCounter: sql`${conversations.seqCounter} + 1`, updatedAt: nowIso() })
      .where(eq(conversations.id, conv.id))
      .returning({ seq: conversations.seqCounter })
    const [row] = await tx
      .insert(messages)
      .values({
        conversationId: conv.id,
        seq: bumped!.seq,
        senderId: me,
        body: text,
        replyToId,
        clientId,
        createdAt: nowIso(),
      })
      .returning()
    return { row: row!, created: true }
  })

  const view = await messageView(outcome.row, member.joinSeq)
  if (!outcome.created) {
    res.json({ message: view })
    return
  }
  await publishMessage('message', outcome.row)
  res.status(201).json({ message: view })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const { conv } = await membership(idOrNotFound(req.params['id'], 'chat'), userIdOf(res))
  const seq = bodyOf(req)['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new HttpError(400, 'seq must be a whole number')
  }
  const upTo = Math.min(seq, conv.seqCounter)
  await db
    .update(conversationMembers)
    .set({ lastReadSeq: sql`max(${conversationMembers.lastReadSeq}, ${upTo})` })
    .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.userId, userIdOf(res))))
  res.json({})
})

// ---------- members ----------

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = userIdOf(res)
  const { conv, member } = await membership(idOrNotFound(req.params['id'], 'chat'), me)
  if (conv.ownerId !== me) throw new HttpError(403, 'only the owner can add people')
  if (conv.directKey !== null) throw new HttpError(400, 'direct chats cannot have more people')

  const email = rules.normalizeEmail(bodyOf(req)['email'])
  const [target] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
  if (!target) throw new HttpError(404, 'no account with that email')

  const current = (
    await db.select({ userId: conversationMembers.userId }).from(conversationMembers).where(eq(conversationMembers.conversationId, conv.id))
  ).map((r) => r.userId)
  if (current.includes(target.id)) throw new HttpError(409, 'already in this chat')
  if (current.length + 1 > rules.MAX_GROUP_MEMBERS) {
    throw new HttpError(400, `a chat can have at most ${rules.MAX_GROUP_MEMBERS} people`)
  }
  await ensureMayTalk([...current, target.id])

  // The new person sees only messages from now on.
  await ensureMember(conv.id, target.id, conv.seqCounter)
  res.json({ conversation: await conversationView(conv, member) })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = userIdOf(res)
  const convId = idOrNotFound(req.params['id'], 'chat')
  const targetId = idOrNotFound(req.params['userId'], 'member')
  const { conv } = await membership(convId, me)

  const isSelf = targetId === me
  const isGroup = conv.directKey === null
  if (!isSelf && (!isGroup || conv.ownerId !== me)) {
    throw new HttpError(403, 'only the owner of a group can remove people')
  }

  const [gone] = await db
    .delete(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, convId), eq(conversationMembers.userId, targetId)))
    .returning({ userId: conversationMembers.userId })
  if (!gone) throw new HttpError(404, 'not a member')

  // An owner who leaves hands the group to the longest-standing member.
  if (isSelf && isGroup && conv.ownerId === me) {
    const [next] = await db
      .select({ userId: conversationMembers.userId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, convId))
      .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))
      .limit(1)
    if (next) await db.update(conversations).set({ ownerId: next.userId }).where(eq(conversations.id, convId))
  }
  res.json({})
})

// ---------- editing ----------

/** A message the caller sent, in a chat they are still in. */
async function ownMessage(messageId: number, me: number): Promise<{ row: MessageRow; member: MemberRow }> {
  const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1)
  if (!row) throw new HttpError(404, 'message not found')
  const { member } = await membership(row.conversationId, me)
  if (row.senderId !== me) throw new HttpError(403, 'you can only change your own messages')
  return { row, member }
}

chatRouter.patch('/messages/:id', async (req, res) => {
  const me = userIdOf(res)
  const { row, member } = await ownMessage(idOrNotFound(req.params['id'], 'message'), me)
  const text = rules.chatBody(bodyOf(req)['body'])
  if (row.deletedAt) throw new HttpError(400, 'message was deleted')

  const [updated] = await db
    .update(messages)
    .set({ body: text, editedAt: nowIso() })
    .where(eq(messages.id, row.id))
    .returning()
  await publishMessage('message-changed', updated!)
  res.json({ message: await messageView(updated!, member.joinSeq) })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const me = userIdOf(res)
  const { row, member } = await ownMessage(idOrNotFound(req.params['id'], 'message'), me)

  if (row.deletedAt) {
    res.json({ message: await messageView(row, member.joinSeq) })
    return
  }
  const [updated] = await db
    .update(messages)
    .set({ body: '', deletedAt: nowIso() })
    .where(eq(messages.id, row.id))
    .returning()
  await publishMessage('message-changed', updated!)
  res.json({ message: await messageView(updated!, member.joinSeq) })
})

// ---------- live events ----------

chatRouter.get('/events', (req, res) => {
  const me = userIdOf(res)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  subscribe(me, res)

  // Comment lines keep proxies from closing an idle connection.
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(ping)
    unsubscribe(me, res)
  })
})
