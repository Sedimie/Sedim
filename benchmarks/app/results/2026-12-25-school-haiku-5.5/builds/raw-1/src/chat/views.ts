import { and, asc, count, desc, eq, gte, inArray, ne, isNull } from 'drizzle-orm'
import { db } from '../db/index.js'
import { conversationMembers, conversations, messages, users } from '../db/schema.js'
import type { UserRow } from '../middleware/session.js'

export type MessageRow = typeof messages.$inferSelect
export type ConversationRow = typeof conversations.$inferSelect

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/**
 * Who may reach whom (3.1). Teachers reach everybody. Students reach teachers and
 * students of their own class. The relation is symmetric.
 */
export function canReach(a: Pick<UserRow, 'role' | 'classId'>, b: Pick<UserRow, 'role' | 'classId'>): boolean {
  if (a.role === 'teacher' || b.role === 'teacher') return true
  return a.classId !== null && a.classId === b.classId
}

/**
 * Message as the API shows it to one viewer. `viewerFromSeq` is the first seq the viewer
 * may see; a reply to an earlier message is shown as null to them (5.4). `null` means no limit.
 */
export function messageView(row: MessageRow, reply: MessageRow | null, viewerFromSeq: number | null) {
  let replyTo: { id: number; body: string } | null = null
  if (reply && (viewerFromSeq === null || reply.seq >= viewerFromSeq)) {
    replyTo = { id: reply.id, body: reply.body }
  }
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    clientId: row.clientId,
    body: row.body,
    replyTo: row.replyToId === null ? null : replyTo,
    createdAt: new Date(row.createdAt).toISOString(),
    editedAt: iso(row.editedAt),
    deletedAt: iso(row.deletedAt),
  }
}

/** Views for several messages for one viewer, loading the replied messages in one query. */
export async function messageViews(rows: MessageRow[], viewerFromSeq: number | null) {
  const replyIds = [...new Set(rows.map((r) => r.replyToId).filter((id): id is number => id !== null))]
  const replies = replyIds.length
    ? await db.select().from(messages).where(inArray(messages.id, replyIds))
    : []
  const byId = new Map(replies.map((r) => [r.id, r]))
  return rows.map((r) => messageView(r, r.replyToId === null ? null : (byId.get(r.replyToId) ?? null), viewerFromSeq))
}

/** Conversation as one member sees it. */
export async function conversationView(conversationId: number, viewerId: number) {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1)
  if (!conv) throw new Error(`conversation ${conversationId} vanished`)
  const [me] = await db
    .select()
    .from(conversationMembers)
    .where(and(eq(conversationMembers.conversationId, conversationId), eq(conversationMembers.userId, viewerId)))
    .limit(1)
  if (!me) throw new Error('viewer is not a member')

  const memberRows = await db
    .select({ userId: conversationMembers.userId, name: users.name })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(eq(conversationMembers.conversationId, conversationId))
    .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))

  const [unreadRow] = await db
    .select({ n: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        gte(messages.seq, me.fromSeq),
        gte(messages.seq, me.lastReadSeq + 1),
        ne(messages.senderId, viewerId),
        isNull(messages.deletedAt),
      ),
    )

  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gte(messages.seq, me.fromSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)
  const [lastMessage] = last ? await messageViews([last], me.fromSeq) : [null]

  return {
    id: conv.id,
    kind: conv.kind,
    title: conv.title,
    ownerId: conv.ownerId,
    members: memberRows,
    unread: unreadRow?.n ?? 0,
    lastMessage: lastMessage ?? null,
    lastActivityAt: new Date(conv.lastActivityAt).toISOString(),
    createdAt: new Date(conv.createdAt).toISOString(),
  }
}
