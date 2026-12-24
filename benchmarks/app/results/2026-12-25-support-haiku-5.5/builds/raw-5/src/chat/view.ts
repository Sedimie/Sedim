import { and, asc, count, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm'
import { db } from '../db'
import { conversations, members, messages, users } from '../db/schema'
import { HttpError } from '../http'
import { publish } from './events'

export type ConversationRow = typeof conversations.$inferSelect
export type MemberRow = typeof members.$inferSelect
export type MessageRow = typeof messages.$inferSelect

export async function getConversation(id: number): Promise<ConversationRow | undefined> {
  const [row] = await db.select().from(conversations).where(eq(conversations.id, id)).limit(1)
  return row
}

export async function findMembership(conversationId: number, userId: number): Promise<MemberRow | undefined> {
  const [row] = await db
    .select()
    .from(members)
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
    .limit(1)
  return row
}

export async function getMessage(id: number): Promise<MessageRow | undefined> {
  const [row] = await db.select().from(messages).where(eq(messages.id, id)).limit(1)
  return row
}

export async function listMembers(conversationId: number) {
  return db
    .select({ userId: members.userId, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversationId))
    .orderBy(asc(members.joinedAt), asc(members.userId))
}

/**
 * Shapes messages for one viewer. A reply target the viewer cannot see
 * (it is older than their join point) comes back with an empty body.
 */
export async function toMessageDtos(rows: MessageRow[], viewerFromSeq: number) {
  const replyIds = [...new Set(rows.map((r) => r.replyToId).filter((x): x is number => x !== null))]
  const targets = replyIds.length
    ? await db.select().from(messages).where(inArray(messages.id, replyIds))
    : []
  const byId = new Map(targets.map((t) => [t.id, t] as const))

  return rows.map((r) => {
    let replyTo: { id: number; body: string } | null = null
    if (r.replyToId !== null) {
      const target = byId.get(r.replyToId)
      replyTo = {
        id: r.replyToId,
        body: target && target.seq > viewerFromSeq ? target.body : '',
      }
    }
    return {
      id: r.id,
      conversationId: r.conversationId,
      seq: r.seq,
      senderId: r.senderId,
      body: r.body,
      replyTo,
      createdAt: r.createdAt,
      editedAt: r.editedAt,
      deletedAt: r.deletedAt,
    }
  })
}

export async function conversationDto(conv: ConversationRow, me: MemberRow) {
  const [{ unread }] = await db
    .select({ unread: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        gt(messages.seq, Math.max(me.lastReadSeq, me.fromSeq)),
        ne(messages.senderId, me.userId),
        isNull(messages.deletedAt),
      ),
    )
  const [last] = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conv.id), gt(messages.seq, me.fromSeq)))
    .orderBy(desc(messages.seq))
    .limit(1)
  const lastMessage = last ? (await toMessageDtos([last], me.fromSeq))[0] : null

  return {
    id: conv.id,
    title: conv.title,
    isGroup: conv.isGroup,
    ownerId: conv.ownerId,
    members: await listMembers(conv.id),
    unread,
    lastMessage,
  }
}

export async function conversationView(conversationId: number, userId: number) {
  const conv = await getConversation(conversationId)
  const me = await findMembership(conversationId, userId)
  if (!conv || !me) throw new HttpError(404, 'conversation not found')
  return conversationDto(conv, me)
}

/** Sends a new or changed message to everyone who can see it. */
export async function broadcastMessage(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  const recipients = await db
    .select()
    .from(members)
    .where(eq(members.conversationId, row.conversationId))
  for (const m of recipients) {
    if (m.fromSeq >= row.seq) continue // joined after this message
    const [message] = await toMessageDtos([row], m.fromSeq)
    publish([m.userId], { type, message })
  }
}

export function notifyMembership(conversationId: number, userIds: number[]): void {
  publish(userIds, { type: 'members-changed', conversationId })
}
