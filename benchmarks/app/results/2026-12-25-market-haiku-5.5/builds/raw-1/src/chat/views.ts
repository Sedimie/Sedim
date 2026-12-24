import { and, asc, count, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm'
import { db } from '../db'
import { conversationMembers, conversations, messages, users } from '../db/schema'

export type MessageRow = typeof messages.$inferSelect
export type ConversationRow = typeof conversations.$inferSelect
export type MemberRow = typeof conversationMembers.$inferSelect

export interface MessageView {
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

/** The earlier messages that the given rows reply to, fetched in one query. */
export async function loadReplyMap(rows: MessageRow[]): Promise<Map<number, MessageRow>> {
  const ids = [...new Set(rows.map((r) => r.replyToId).filter((id): id is number => id !== null))]
  if (ids.length === 0) return new Map()
  const found = await db.select().from(messages).where(inArray(messages.id, ids))
  return new Map(found.map((r) => [r.id, r]))
}

/**
 * Shapes a message for one viewer. `minSeq` is the viewer's joinSeq.
 * A reply target the viewer cannot see (from before they joined) comes back as null,
 * so the viewer never gets old text through a reply.
 */
export function toMessageView(row: MessageRow, replies: Map<number, MessageRow>, minSeq: number): MessageView {
  const reply = row.replyToId !== null ? replies.get(row.replyToId) : undefined
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    body: row.body,
    replyTo: reply && reply.seq > minSeq ? { id: reply.id, body: reply.body } : null,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    deletedAt: row.deletedAt,
  }
}

export async function messageViews(rows: MessageRow[], minSeq: number): Promise<MessageView[]> {
  const replies = await loadReplyMap(rows)
  return rows.map((r) => toMessageView(r, replies, minSeq))
}

export async function messageView(row: MessageRow, minSeq: number): Promise<MessageView> {
  const [view] = await messageViews([row], minSeq)
  return view!
}

export async function conversationView(conv: ConversationRow, member: MemberRow) {
  const members = await db
    .select({ userId: conversationMembers.userId, name: users.displayName })
    .from(conversationMembers)
    .innerJoin(users, eq(users.id, conversationMembers.userId))
    .where(eq(conversationMembers.conversationId, conv.id))
    .orderBy(asc(conversationMembers.joinedAt), asc(conversationMembers.userId))

  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, member.joinSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)

  const [{ unread }] = await db
    .select({ unread: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        gt(messages.seq, Math.max(member.lastReadSeq, member.joinSeq)),
        ne(messages.senderId, member.userId),
        isNull(messages.deletedAt),
      ),
    )

  return {
    id: conv.id,
    title: conv.title,
    ownerId: conv.ownerId,
    members,
    unread,
    lastMessage: last ? await messageView(last, member.joinSeq) : null,
  }
}
