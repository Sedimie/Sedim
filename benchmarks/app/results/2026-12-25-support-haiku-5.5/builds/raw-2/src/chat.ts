import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Router, type Request, type Response } from 'express'
import { db } from './db/index'
import { conversationMembers, conversations, messages, users } from './db/schema'
import { publish, subscribe, unsubscribe } from './events'
import { requireLogin, type UserRow } from './auth'
import { charLength, isTeamEmail, normalizeEmail, redactCards } from './security'

type ConvRow = typeof conversations.$inferSelect
type MemberRow = typeof conversationMembers.$inferSelect
type MsgRow = typeof messages.$inferSelect

export type MessageView = {
  id: number
  conversationId: number
  seq: number
  senderId: number
  body: string
  replyTo: { id: number; body: string } | null
  createdAt: string
  editedAt: string | null
  deletedAt: string | null
}

type ConversationView = {
  id: number
  title: string | null
  isGroup: boolean
  ownerId: number | null
  members: { userId: number; name: string }[]
  unread: number
  lastMessage: MessageView | null
}

const MAX_BODY = 1000
const PAGE = 50

export const chatRouter = Router()
chatRouter.use(requireLogin)

// ---- Helpers ----

function bodyOf(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>
}

function idParam(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message)
}

/** Returns the redacted text, or null when the input is not 1 to 1000 characters. */
function cleanBody(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const len = charLength(raw)
  if (len < 1 || len > MAX_BODY) return null
  const redacted = redactCards(raw)
  return charLength(redacted) <= MAX_BODY ? redacted : null
}

async function loadConversation(id: number): Promise<ConvRow | null> {
  const [row] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1)
  return row ?? null
}

async function activeMembership(conversationId: number, userId: number): Promise<MemberRow | null> {
  const [row] = await db
    .select()
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
        eq(conversationMembers.active, true),
      ),
    )
    .limit(1)
  return row ?? null
}

async function activeMemberIds(conversationId: number): Promise<number[]> {
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.active, true)))
  return rows.map((r) => r.userId)
}

/** Loads a conversation the user actively belongs to. Sends 404 and returns null otherwise. */
async function ownConversation(res: Response, me: UserRow, rawId: string) {
  const id = idParam(rawId)
  const conv = id === null ? null : await loadConversation(id)
  const member = conv ? await activeMembership(conv.id, me.id) : null
  if (!conv || !member) {
    res.status(404).json({ error: 'conversation not found' })
    return null
  }
  return { conv, member }
}

async function toMessageViews(rows: MsgRow[]): Promise<MessageView[]> {
  const replyIds = [...new Set(rows.map((r) => r.replyToId).filter((x): x is number => x !== null))]
  const replyBodies = new Map<number, string>()
  if (replyIds.length > 0) {
    const replied = await db
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(inArray(messages.id, replyIds))
    for (const r of replied) replyBodies.set(r.id, r.body)
  }
  return rows.map((m) => ({
    id: m.id,
    conversationId: m.conversationId,
    seq: m.seq,
    senderId: m.senderId,
    body: m.body,
    replyTo:
      m.replyToId === null ? null : { id: m.replyToId, body: replyBodies.get(m.replyToId) ?? '' },
    createdAt: m.createdAt.toISOString(),
    editedAt: m.editedAt?.toISOString() ?? null,
    deletedAt: m.deletedAt?.toISOString() ?? null,
  }))
}

/** The conversation as one member sees it. Messages before they joined are hidden. */
async function conversationView(conv: ConvRow, me: MemberRow): Promise<ConversationView> {
  const members = await db
    .select({ userId: conversationMembers.userId, name: users.name })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.active, true)))
    .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))

  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, me.joinSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)

  const [{ value: unread }] = await db
    .select({ value: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        gt(messages.seq, Math.max(me.joinSeq, me.lastReadSeq)),
        ne(messages.senderId, me.userId),
        isNull(messages.deletedAt),
      ),
    )

  return {
    id: conv.id,
    title: conv.title,
    isGroup: conv.isGroup,
    ownerId: conv.ownerId,
    members,
    unread,
    lastMessage: last ? (await toMessageViews([last]))[0]! : null,
  }
}

/** Sends each active member their current view of the conversation. */
async function publishConversation(conversationId: number): Promise<void> {
  const conv = await loadConversation(conversationId)
  if (!conv) return
  const memberRows = await db
    .select()
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.active, true)))
  for (const m of memberRows) {
    publish([m.userId], { type: 'conversation', conversation: await conversationView(conv, m) })
  }
}

// ---- Conversations ----

chatRouter.post('/conversations', async (req, res) => {
  const me = req.authUser!
  const body = bodyOf(req)
  const emails = body['emails']
  if (!Array.isArray(emails) || emails.length === 0) {
    return void res.status(400).json({ error: 'emails must be a non-empty list' })
  }
  const normalized = emails.map((e) => normalizeEmail(e))
  if (normalized.some((e) => e === null)) return void res.status(400).json({ error: 'invalid email' })
  const others = [...new Set(normalized as string[])].filter((e) => e !== me.email)
  if (others.length === 0) return void res.status(400).json({ error: 'choose at least one other person' })

  const rawTitle = body['title']
  if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') {
    return void res.status(400).json({ error: 'title must be text' })
  }
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  if (charLength(title) > 100) return void res.status(400).json({ error: 'title is too long' })

  // One email with no title is one-to-one. Anything else is a group and needs a title.
  const isGroup = others.length > 1 || title !== ''
  if (isGroup && title === '') return void res.status(400).json({ error: 'a group needs a title' })

  const targets = await db.select().from(users).where(inArray(users.email, others))
  if (targets.length !== others.length) return void res.status(400).json({ error: 'unknown email' })
  if (!isTeamEmail(me.email) && targets.some((t) => !isTeamEmail(t.email))) {
    return void res.status(403).json({ error: 'guests can only chat with team members' })
  }

  if (!isGroup) {
    const other = targets[0]!
    const peer = alias(conversationMembers, 'peer')
    const [found] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .innerJoin(
        conversationMembers,
        and(eq(conversationMembers.conversationId, conversations.id), eq(conversationMembers.userId, me.id)),
      )
      .innerJoin(peer, and(eq(peer.conversationId, conversations.id), eq(peer.userId, other.id)))
      .where(eq(conversations.isGroup, false))
      .limit(1)
    if (found) {
      const member = await activeMembership(found.id, me.id)
      const conv = await loadConversation(found.id)
      if (member && conv) {
        return void res.json({ conversation: await conversationView(conv, member) })
      }
    }
  }

  const now = new Date()
  const conv = await db.transaction(async (tx) => {
    const [c] = await tx
      .insert(conversations)
      .values({
        title: isGroup ? title : null,
        isGroup,
        ownerId: isGroup ? me.id : null,
        lastSeq: 0,
        createdAt: now,
        lastActivityAt: now,
      })
      .returning()
    await tx.insert(conversationMembers).values(
      [me, ...targets].map((u) => ({
        conversationId: c.id,
        userId: u.id,
        active: true,
        joinSeq: 0,
        lastReadSeq: 0,
        joinedAt: now,
      })),
    )
    return c
  })

  await publishConversation(conv.id)
  const member = await activeMembership(conv.id, me.id)
  res.status(201).json({ conversation: await conversationView(conv, member!) })
})

chatRouter.get('/conversations', async (req, res) => {
  const me = req.authUser!
  const rows = await db
    .select({ conv: conversations, member: conversationMembers })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversations.id, conversationMembers.conversationId))
    .where(and(eq(conversationMembers.userId, me.id), eq(conversationMembers.active, true)))
    .orderBy(desc(conversations.lastActivityAt), desc(conversations.id))
  const list = []
  for (const r of rows) list.push(await conversationView(r.conv, r.member))
  res.json({ conversations: list })
})

// ---- Members ----

chatRouter.post('/conversations/:id/members', async (req, res) => {
  const me = req.authUser!
  const ctx = await ownConversation(res, me, req.params.id)
  if (!ctx) return
  const { conv } = ctx
  if (!conv.isGroup) return void res.status(400).json({ error: 'not a group' })
  if (conv.ownerId !== me.id) return void res.status(403).json({ error: 'only the owner can add people' })

  const email = normalizeEmail(bodyOf(req)['email'])
  if (!email) return void res.status(400).json({ error: 'invalid email' })
  const [target] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  if (!target) return void res.status(400).json({ error: 'unknown email' })
  if (!isTeamEmail(me.email) && !isTeamEmail(target.email)) {
    return void res.status(403).json({ error: 'guests can only add team members' })
  }

  if (!(await activeMembership(conv.id, target.id))) {
    // joinSeq is read in the same statement, so the new member sees only later messages.
    const joinSeq = sql`(select last_seq from conversations where id = ${conv.id})`
    const now = new Date()
    await db
      .insert(conversationMembers)
      .values({
        conversationId: conv.id,
        userId: target.id,
        active: true,
        joinSeq,
        lastReadSeq: joinSeq,
        joinedAt: now,
      })
      .onConflictDoUpdate({
        target: [conversationMembers.conversationId, conversationMembers.userId],
        set: { active: true, joinSeq, lastReadSeq: joinSeq, joinedAt: now },
      })
    await publishConversation(conv.id)
  }
  res.json({ ok: true })
})

chatRouter.delete('/conversations/:id/members/:userId', async (req, res) => {
  const me = req.authUser!
  const ctx = await ownConversation(res, me, req.params.id)
  if (!ctx) return
  const { conv } = ctx
  const targetId = idParam(req.params.userId)
  if (targetId === null) return void res.status(400).json({ error: 'invalid user id' })

  if (targetId === me.id) {
    // Leaving.
    if (!conv.isGroup) return void res.status(400).json({ error: 'cannot leave a one-to-one chat' })
    await db
      .update(conversationMembers)
      .set({ active: false })
      .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.userId, me.id)))
    if (conv.ownerId === me.id) {
      // Ownership passes to the member who has been in the group longest.
      const [next] = await db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.active, true)))
        .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))
        .limit(1)
      await db
        .update(conversations)
        .set({ ownerId: next?.userId ?? null })
        .where(eq(conversations.id, conv.id))
    }
    publish([me.id], { type: 'conversation-removed', conversationId: conv.id })
    await publishConversation(conv.id)
    return void res.json({ ok: true })
  }

  if (!conv.isGroup) return void res.status(400).json({ error: 'cannot remove people from a one-to-one chat' })
  if (conv.ownerId !== me.id) return void res.status(403).json({ error: 'only the owner can remove people' })
  const removed = await db
    .update(conversationMembers)
    .set({ active: false })
    .where(
      and(
        eq(conversationMembers.conversationId, conv.id),
        eq(conversationMembers.userId, targetId),
        eq(conversationMembers.active, true),
      ),
    )
    .returning({ userId: conversationMembers.userId })
  if (removed.length === 0) return void res.status(404).json({ error: 'not a member' })

  publish([targetId], { type: 'conversation-removed', conversationId: conv.id })
  await publishConversation(conv.id)
  res.json({ ok: true })
})

// ---- Messages ----

chatRouter.get('/conversations/:id/messages', async (req, res) => {
  const me = req.authUser!
  const ctx = await ownConversation(res, me, req.params.id)
  if (!ctx) return
  const { conv, member } = ctx

  const rawBefore = req.query['before']
  if (rawBefore !== undefined && (typeof rawBefore !== 'string' || !/^\d+$/.test(rawBefore))) {
    return void res.status(400).json({ error: 'before must be a sequence number' })
  }
  const conditions: SQL[] = [eq(messages.conversationId, conv.id), gt(messages.seq, member.joinSeq)]
  if (typeof rawBefore === 'string') conditions.push(lt(messages.seq, Number(rawBefore)))

  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.seq))
    .limit(PAGE)
  res.json({ messages: (await toMessageViews(rows)).reverse() })
})

chatRouter.post('/conversations/:id/messages', async (req, res) => {
  const me = req.authUser!
  const ctx = await ownConversation(res, me, req.params.id)
  if (!ctx) return
  const { conv, member } = ctx

  const body = bodyOf(req)
  const text = cleanBody(body['body'])
  if (text === null) return void res.status(400).json({ error: 'body must be 1 to 1000 characters' })
  const clientId = body['clientId']
  if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    return void res.status(400).json({ error: 'clientId must be 1 to 64 letters or digits' })
  }

  // A retry with the same clientId returns the message that was already stored.
  const findRetry = async () => {
    const [row] = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conv.id),
          eq(messages.senderId, me.id),
          eq(messages.clientId, clientId),
        ),
      )
      .limit(1)
    return row ?? null
  }
  const existing = await findRetry()
  if (existing) return void res.status(200).json({ message: (await toMessageViews([existing]))[0] })

  const replyRaw = body['replyTo']
  let replyToId: number | null = null
  if (replyRaw !== undefined && replyRaw !== null) {
    if (typeof replyRaw !== 'number' || !Number.isInteger(replyRaw)) {
      return void res.status(400).json({ error: 'replyTo must be a message id' })
    }
    const [target] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, replyRaw),
          eq(messages.conversationId, conv.id),
          gt(messages.seq, member.joinSeq),
        ),
      )
      .limit(1)
    if (!target) return void res.status(400).json({ error: 'replyTo is not a message in this conversation' })
    replyToId = target.id
  }

  const now = new Date()
  let row: MsgRow
  try {
    row = await db.transaction(async (tx) => {
      const [c] = await tx
        .update(conversations)
        .set({ lastSeq: sql`${conversations.lastSeq} + 1`, lastActivityAt: now })
        .where(eq(conversations.id, conv.id))
        .returning({ lastSeq: conversations.lastSeq })
      const [m] = await tx
        .insert(messages)
        .values({
          conversationId: conv.id,
          seq: c.lastSeq,
          senderId: me.id,
          body: text,
          replyToId,
          clientId,
          createdAt: now,
        })
        .returning()
      return m
    })
  } catch (err) {
    // A concurrent retry won the race on the unique (sender, clientId) index.
    if (!isUniqueViolation(err)) throw err
    const again = await findRetry()
    if (!again) throw err
    return void res.status(200).json({ message: (await toMessageViews([again]))[0] })
  }

  const [view] = await toMessageViews([row])
  publish(await activeMemberIds(conv.id), { type: 'message', message: view })
  res.status(201).json({ message: view })
})

chatRouter.post('/conversations/:id/read', async (req, res) => {
  const me = req.authUser!
  const ctx = await ownConversation(res, me, req.params.id)
  if (!ctx) return
  const { conv, member } = ctx
  const seq = bodyOf(req)['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    return void res.status(400).json({ error: 'seq must be a whole number' })
  }
  const upTo = Math.min(seq, conv.lastSeq)
  if (upTo > member.lastReadSeq) {
    await db
      .update(conversationMembers)
      .set({ lastReadSeq: upTo })
      .where(and(eq(conversationMembers.conversationId, conv.id), eq(conversationMembers.userId, me.id)))
  }
  res.json({ ok: true, lastReadSeq: Math.max(upTo, member.lastReadSeq) })
})

async function loadMessage(id: number): Promise<MsgRow | null> {
  const [row] = await db.select().from(messages).where(eq(messages.id, id)).limit(1)
  return row ?? null
}

chatRouter.patch('/messages/:id', async (req, res) => {
  const me = req.authUser!
  const id = idParam(req.params.id)
  const msg = id === null ? null : await loadMessage(id)
  if (!msg) return void res.status(404).json({ error: 'message not found' })
  if (msg.senderId !== me.id) return void res.status(403).json({ error: 'only the sender can edit' })
  if (!(await activeMembership(msg.conversationId, me.id))) {
    return void res.status(403).json({ error: 'you are no longer in this conversation' })
  }
  if (msg.deletedAt) return void res.status(400).json({ error: 'message was deleted' })

  const text = cleanBody(bodyOf(req)['body'])
  if (text === null) return void res.status(400).json({ error: 'body must be 1 to 1000 characters' })

  const [updated] = await db
    .update(messages)
    .set({ body: text, editedAt: new Date() })
    .where(eq(messages.id, msg.id))
    .returning()
  const [view] = await toMessageViews([updated])
  publish(await activeMemberIds(msg.conversationId), { type: 'message-changed', message: view })
  res.json({ message: view })
})

chatRouter.delete('/messages/:id', async (req, res) => {
  const me = req.authUser!
  const id = idParam(req.params.id)
  const msg = id === null ? null : await loadMessage(id)
  if (!msg) return void res.status(404).json({ error: 'message not found' })
  if (msg.senderId !== me.id) return void res.status(403).json({ error: 'only the sender can delete' })
  if (!(await activeMembership(msg.conversationId, me.id))) {
    return void res.status(403).json({ error: 'you are no longer in this conversation' })
  }

  if (!msg.deletedAt) {
    const [updated] = await db
      .update(messages)
      .set({ body: '', deletedAt: new Date() })
      .where(eq(messages.id, msg.id))
      .returning()
    const [view] = await toMessageViews([updated])
    publish(await activeMemberIds(msg.conversationId), { type: 'message-changed', message: view })
    return void res.json({ message: view })
  }
  const [view] = await toMessageViews([msg])
  res.json({ message: view })
})

// ---- Events ----

chatRouter.get('/events', (req, res) => {
  const me = req.authUser!
  res.status(200).set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.flushHeaders()
  res.write(': connected\n\n')
  subscribe(me.id, res)
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe(me.id, res)
  })
})
