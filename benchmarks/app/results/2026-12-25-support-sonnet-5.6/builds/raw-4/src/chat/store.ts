import { and, count, desc, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm'
import { db } from '../db/index'
import { conversations, members, messages, users } from '../db/schema'
import { HttpError } from '../http'
import { send } from './events'

export type Conversation = typeof conversations.$inferSelect
export type Member = typeof members.$inferSelect
export type Message = typeof messages.$inferSelect

/** The conversation as seen by a member. Others get 404, so ids reveal nothing. */
export async function membership(conversationId: string, userId: string) {
  const [row] = await db.select({ conversation: conversations, member: members }).from(members)
    .innerJoin(conversations, eq(conversations.id, members.conversationId))
    .where(and(eq(members.conversationId, conversationId), eq(members.userId, userId)))
  if (!row) throw new HttpError(404, 'No such conversation')
  return row
}

const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString())

/** Formats messages of one conversation for one viewer. */
export async function present(rows: Message[], viewer: Member) {
  const ids = [...new Set(rows.flatMap((m) => (m.replyToId ? [m.replyToId] : [])))]
  const quoted = new Map(
    ids.length ? (await db.select().from(messages).where(inArray(messages.id, ids))).map((m) => [m.id, m]) : [],
  )
  return rows.map((m) => {
    const target = m.replyToId ? quoted.get(m.replyToId) : undefined
    return {
      id: m.id,
      conversationId: m.conversationId,
      seq: m.seq,
      senderId: m.senderId,
      clientId: m.clientId,
      body: m.body,
      // Text from before the viewer joined stays hidden, also in quotes.
      replyTo: target ? { id: target.id, body: target.seq > viewer.joinedSeq ? target.body : '' } : null,
      createdAt: iso(m.createdAt)!,
      editedAt: iso(m.editedAt),
      deletedAt: iso(m.deletedAt),
    }
  })
}

/** Sends a message event to every member who may see the message. */
export async function publish(type: 'message' | 'message-changed', message: Message): Promise<void> {
  const rows = await db.select().from(members)
    .where(and(eq(members.conversationId, message.conversationId), lt(members.joinedSeq, message.seq)))
  for (const member of rows) {
    const [shown] = await present([message], member)
    send(member.userId, { type, message: shown })
  }
}

export async function describe(conversation: Conversation, viewer: Member) {
  const people = await db.select({ userId: users.id, name: users.name }).from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.conversationId, conversation.id))
  const [last] = await db.select().from(messages)
    .where(and(eq(messages.conversationId, conversation.id), gt(messages.seq, viewer.joinedSeq)))
    .orderBy(desc(messages.seq)).limit(1)
  const [unread] = await db.select({ n: count() }).from(messages).where(and(
    eq(messages.conversationId, conversation.id),
    gt(messages.seq, Math.max(viewer.joinedSeq, viewer.readSeq)),
    ne(messages.senderId, viewer.userId),
    isNull(messages.deletedAt),
  ))
  return {
    id: conversation.id,
    title: conversation.title,
    members: people,
    unread: unread!.n,
    lastMessage: last ? (await present([last], viewer))[0]! : null,
  }
}
