import express, { type Request } from 'express'
import { and, asc, desc, eq, gt, inArray, isNull, lt, type SQL, sql } from 'drizzle-orm'
import { db } from '../db'
import { conversations, members, messages, users } from '../db/schema'
import { requireUser, type UserRow } from '../auth/session'
import { bodyOf, HttpError, isTeamEmail, isUniqueError, normalizeEmail } from '../http'
import { subscribe } from './events'
import { cleanMessageBody, parseId, parseTitle } from './rules'
import {
  broadcastMessage,
  conversationDto,
  conversationView,
  findMembership,
  getConversation,
  getMessage,
  notifyMembership,
  toMessageDtos,
  type ConversationRow,
  type MemberRow,
  type MessageRow,
} from './view'

export const chatRouter = express.Router()
chatRouter.use(requireUser)

const CLIENT_ID_RE = /^[A-Za-z0-9]{1,64}$/

function currentUser(req: Request): UserRow {
  return req.auth!.user
}

function idParam(v: string): number {
  const n = parseId(v)
  if (n === null) throw new HttpError(404, 'not found')
  return n
}

/** Membership check. Non-members get 404, so a chat's existence is not revealed. */
async function requireMembership(conversationId: number, userId: number): Promise<MemberRow> {
  const me = await findMembership(conversationId, userId)
  if (!me) throw new HttpError(404, 'conversation not found')
  return me
}

async function requireMessageAccess(messageId: number, userId: number) {
  const row = await getMessage(messageId)
  if (!row) throw new HttpError(404, 'message not found')
  const me = await findMembership(row.conversationId, userId)
  if (!me) throw new HttpError(404, 'message not found')
  return { row, me }
}

/** A one-to-one chat is found again by its key while both people are in it. */
async function findDirect(key: string): Promise<ConversationRow | undefined> {
  const [row] = await db.select().from(conversations).where(eq(conversations.directKey, key)).limit(1)
  return row
}

async function startDirect(
  userId: number,
  otherId: number,
): Promise<{ conv: ConversationRow; created: boolean }> {
  const key = [userId, otherId].sort((a, b) => a - b).join(':')
  const existing = await findDirect(key)
  if (existing) return { conv: existing, created: false }

  const now = Date.now()
  try {
    const conv = await db.transaction(async (tx) => {
      const [c] = await tx
        .insert(conversations)
        .values({ title: null, isGroup: false, ownerId: null, directKey: key, lastSeq: 0, lastActivityAt: now, createdAt: now })
        .returning()
      await tx.insert(members).values(
        [userId, otherId].map((uid) => ({ conversationId: c.id, userId: uid, fromSeq: 0, lastReadSeq: 0, joinedAt: now })),
      )
      return c
    })
    return { conv, created: true }
  } catch (e) {
    // Lost a race with a concurrent start of the same chat.
    if (!isUniqueError(e)) throw e
    const again = await findDirect(key)
    if (!again) throw e
    return { conv: again, created: false }
  }
}

// ---- conversations ----

chatRouter.post('/conversations', async (req, res) => {
  const user = currentUser(req)
  const b = bodyOf(req)
  if (!Array.isArray(b.emails) || b.emails.length === 0) {
    throw new HttpError(400, 'emails must be a non-empty list')
  }
  const normalized = b.emails.map(normalizeEmail)
  if (normalized.some((e) => e === null)) throw new HttpError(400, 'invalid email in list')
  const emails = [...new Set(normalized as string[])]
  if (emails.includes(user.email)) throw new HttpError(400, 'you cannot start a chat with yourself')

  const title = parseTitle(b.title)
  if (emails.length > 1 && title === null) throw new HttpError(400, 'a group needs a title')

  const targets = await db.select().from(users).where(inArray(users.email, emails))
  const found = new Set(targets.map((t) => t.email))
  const missing = emails.find((e) => !found.has(e))
  if (missing !== undefined) throw new HttpError(404, `no account for ${missing}`)

  // Guests may only start chats with team members.
  if (!isTeamEmail(user.email) && targets.some((t) => !isTeamEmail(t.email))) {
    throw new HttpError(403, 'guests can only start chats with team members')
  }

  if (emails.length === 1 && title === null) {
    const { conv, created } = await startDirect(user.id, targets[0].id)
    if (created) notifyMembership(conv.id, [user.id, targets[0].id])
    res.status(created ? 201 : 200).json({ conversation: await conversationView(conv.id, user.id) })
    return
  }

  const now = Date.now()
  const conv = await db.transaction(async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({ title, isGroup: true, ownerId: user.id, lastSeq: 0, lastActivityAt: now, createdAt: now })
      .returning()
    await tx.insert(members).values(
      [user, ...targets].map((u) => ({ conversationId: c.id, userId: u.id, fromSeq: 0, lastReadSeq: 0, joinedAt: now })),
    )
    return c
  })
  notifyMembership(conv.id, [user.id, ...targets.map((t) => t.id)])
  res.status(201).json({ conversation: await conversationView(conv.id, user.id) })
})

chatRouter.get('/conversations', async (req, res) => {
  const user = currentUser(req)
  const myMemberships = await db.select().from(members).where(eq(members.userId, user.id))
  if (myMemberships.length === 0) {
    res.json({ conversations: [] })
    return
  }
  const byConv = new Map(myMemberships.map((m) => [m.conversationId, m] as const))
  const rows = await db
    .select()
    .from(conversations)
    .where(inArray(conversations.id, [...byConv.keys()]))
    .orderBy(desc(conversations.lastActivityAt), desc(conversations.id))

  const out = []
  for (const conv of rows) {
    const me = byConv.get(conv.id)
    if (me) out.push(await conversationDto(conv, me))
  }
  res.json({ conversations: out })
})

// ---- messages ----

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const user = currentUser(req)
  const conversationId = idParam(req.params.id)
  const me = await requireMembership(conversationId, user.id)

  let before: number | undefined
  const raw: unknown = req.query.before
  if (raw !== undefined) {
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new HttpError(400, 'before must be a seq number')
    before = Number(raw)
  }

  const conds: SQL[] = [eq(messages.conversationId, conversationId), gt(messages.seq, me.fromSeq)]
  if (before !== undefined) conds.push(lt(messages.seq, before))
  const rows = (
    await db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(desc(messages.seq))
      .limit(50)
  ).reverse()
  res.json({ messages: await toMessageDtos(rows, me.fromSeq) })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const user = currentUser(req)
  const conversationId = idParam(req.params.id)
  const me = await requireMembership(conversationId, user.id)

  const b = bodyOf(req)
  const body = cleanMessageBody(b.body)
  const clientId = b.clientId
  if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) {
    throw new HttpError(400, 'clientId must be 1 to 64 letters and digits')
  }
  const replyTo = b.replyTo === undefined || b.replyTo === null ? null : parseId(b.replyTo)
  if (b.replyTo !== undefined && b.replyTo !== null && replyTo === null) {
    throw new HttpError(400, 'replyTo must be a message id')
  }

  // A retry after a lost connection returns the message that was already stored.
  const findSent = async () => {
    const [row] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.senderId, user.id),
          eq(messages.clientId, clientId),
        ),
      )
      .limit(1)
    return row
  }
  const existing = await findSent()
  if (existing) {
    res.status(200).json({ message: (await toMessageDtos([existing], me.fromSeq))[0] })
    return
  }

  if (replyTo !== null) {
    const [target] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, replyTo),
          eq(messages.conversationId, conversationId),
          gt(messages.seq, me.fromSeq),
        ),
      )
      .limit(1)
    if (!target) throw new HttpError(400, 'reply target not found in this conversation')
  }

  const now = Date.now()
  const [{ seq }] = await db
    .update(conversations)
    .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: now })
    .where(eq(conversations.id, conversationId))
    .returning({ seq: conversations.lastSeq })

  const inserted = await db
    .insert(messages)
    .values({ conversationId, seq, senderId: user.id, body, clientId, replyToId: replyTo, createdAt: now })
    .onConflictDoNothing()
    .returning()

  if (inserted.length === 0) {
    // Lost a race with a retry of the same message.
    const again = await findSent()
    if (!again) throw new HttpError(409, 'message could not be stored, try again')
    res.status(200).json({ message: (await toMessageDtos([again], me.fromSeq))[0] })
    return
  }

  const row: MessageRow = inserted[0]
  await broadcastMessage('message', row)
  res.status(201).json({ message: (await toMessageDtos([row], me.fromSeq))[0] })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const user = currentUser(req)
  const conversationId = idParam(req.params.id)
  await requireMembership(conversationId, user.id)
  const seq = bodyOf(req).seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new HttpError(400, 'seq must be a whole number')
  }
  const conv = await getConversation(conversationId)
  if (!conv) throw new HttpError(404, 'conversation not found')
  const upTo = Math.min(seq, conv.lastSeq)

  await db
    .update(members)
    .set({ lastReadSeq: sql`max(${members.lastReadSeq}, ${upTo})` })
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, user.id)))
  res.json({ ok: true })
})

chatRouter.patch('/messages/:id', async (req, res) => {
  const user = currentUser(req)
  const { row, me } = await requireMessageAccess(idParam(req.params.id), user.id)
  if (row.senderId !== user.id) throw new HttpError(403, 'you can only edit your own messages')
  if (row.deletedAt !== null) throw new HttpError(400, 'a deleted message cannot be edited')

  const body = cleanMessageBody(bodyOf(req).body)
  const [updated] = await db
    .update(messages)
    .set({ body, editedAt: Date.now() })
    .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
    .returning()
  if (!updated) throw new HttpError(400, 'a deleted message cannot be edited')

  await broadcastMessage('message-changed', updated)
  res.json({ message: (await toMessageDtos([updated], me.fromSeq))[0] })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const user = currentUser(req)
  const { row, me } = await requireMessageAccess(idParam(req.params.id), user.id)
  if (row.senderId !== user.id) throw new HttpError(403, 'you can only delete your own messages')

  if (row.deletedAt === null) {
    const [updated] = await db
      .update(messages)
      .set({ body: '', deletedAt: Date.now() })
      .where(and(eq(messages.id, row.id), isNull(messages.deletedAt)))
      .returning()
    if (updated) await broadcastMessage('message-changed', updated)
  }
  const current = (await getMessage(row.id)) ?? row
  res.json({ message: (await toMessageDtos([current], me.fromSeq))[0] })
})

// ---- group members ----

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const user = currentUser(req)
  const conversationId = idParam(req.params.id)
  await requireMembership(conversationId, user.id)
  const conv = await getConversation(conversationId)
  if (!conv) throw new HttpError(404, 'conversation not found')
  if (!conv.isGroup) throw new HttpError(400, 'people can only be added to a group')
  if (conv.ownerId !== user.id) throw new HttpError(403, 'only the owner can add people')

  const email = normalizeEmail(bodyOf(req).email)
  if (!email) throw new HttpError(400, 'invalid email')
  const [target] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!target) throw new HttpError(404, 'no account for that email')
  if (!isTeamEmail(user.email) && !isTeamEmail(target.email)) {
    throw new HttpError(403, 'guests can only add team members')
  }
  if (await findMembership(conversationId, target.id)) throw new HttpError(409, 'already a member')

  // The new member sees only messages from now on.
  await db.insert(members).values({
    conversationId,
    userId: target.id,
    fromSeq: conv.lastSeq,
    lastReadSeq: conv.lastSeq,
    joinedAt: Date.now(),
  })
  const all = await db.select({ userId: members.userId }).from(members).where(eq(members.conversationId, conversationId))
  notifyMembership(conversationId, all.map((m) => m.userId))
  res.json({ conversation: await conversationView(conversationId, user.id) })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const user = currentUser(req)
  const conversationId = idParam(req.params.id)
  const targetId = idParam(req.params.userId)
  await requireMembership(conversationId, user.id)
  const conv = await getConversation(conversationId)
  if (!conv) throw new HttpError(404, 'conversation not found')

  const before = await db.select({ userId: members.userId }).from(members).where(eq(members.conversationId, conversationId))
  const affected = before.map((m) => m.userId)

  if (targetId !== user.id) {
    // Removing someone else.
    if (!conv.isGroup) throw new HttpError(400, 'people can only be removed from a group')
    if (conv.ownerId !== user.id) throw new HttpError(403, 'only the owner can remove people')
    const target = await findMembership(conversationId, targetId)
    if (!target) throw new HttpError(404, 'not a member')
    await db
      .delete(members)
      .where(and(eq(members.conversationId, conversationId), eq(members.userId, targetId)))
    notifyMembership(conversationId, affected)
    res.json({ ok: true })
    return
  }

  // Leaving.
  await db.transaction(async (tx) => {
    await tx
      .delete(members)
      .where(and(eq(members.conversationId, conversationId), eq(members.userId, user.id)))
    if (!conv.isGroup) {
      // Clear the key so starting this chat again creates a new one.
      await tx.update(conversations).set({ directKey: null }).where(eq(conversations.id, conversationId))
    } else if (conv.ownerId === user.id) {
      // The owner left: hand the group to the longest-standing member.
      const [next] = await tx
        .select({ userId: members.userId })
        .from(members)
        .where(eq(members.conversationId, conversationId))
        .orderBy(asc(members.joinedAt), asc(members.userId))
        .limit(1)
      await tx
        .update(conversations)
        .set({ ownerId: next ? next.userId : null })
        .where(eq(conversations.id, conversationId))
    }
  })
  notifyMembership(conversationId, affected)
  res.json({ ok: true })
})

// ---- live events ----

chatRouter.get('/events', (req, res) => {
  const auth = req.auth!
  subscribe(auth.user.id, auth.session.id, res)
})
