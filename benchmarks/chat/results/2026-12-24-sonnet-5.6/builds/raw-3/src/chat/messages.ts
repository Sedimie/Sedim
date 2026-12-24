import { inArray } from 'drizzle-orm'
import { db } from '../db/index'
import { messages } from './schema'

export type MessageRow = typeof messages.$inferSelect

/**
 * Loads the quoted messages once, then renders each message for one viewer.
 * A viewer who joined after the quoted message gets its id but not its text.
 */
export async function messageRenderer(rows: MessageRow[]) {
  const ids = [...new Set(rows.flatMap(r => r.replyToId ?? []))]
  const quoted = ids.length
    ? await db.select({ id: messages.id, seq: messages.seq, body: messages.body }).from(messages).where(inArray(messages.id, ids))
    : []
  const byId = new Map(quoted.map(q => [q.id, q]))

  return (row: MessageRow, viewerJoinedSeq: number) => {
    const target = row.replyToId ? byId.get(row.replyToId) : undefined
    return {
      id: row.id,
      conversationId: row.conversationId,
      seq: row.seq,
      senderId: row.senderId,
      body: row.body,
      // a deleted message keeps no content, and that includes what it quoted
      replyTo: target && !row.deletedAt ? { id: target.id, body: target.seq > viewerJoinedSeq ? target.body : '' } : null,
      createdAt: row.createdAt,
      editedAt: row.editedAt,
      deletedAt: row.deletedAt,
    }
  }
}
