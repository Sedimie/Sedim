import { eq, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { db } from '../db/index'
import { messages } from './schema'

const parents = alias(messages, 'parent')

/** Messages with the message each one answers. Turn rows into JSON with `present`. */
export function selectMessages(where: SQL | undefined) {
  return db
    .select({
      message: messages,
      parent: { id: parents.id, seq: parents.seq, body: parents.body },
    })
    .from(messages)
    .leftJoin(parents, eq(parents.id, messages.replyToId))
    .where(where)
    .$dynamic()
}

export type MessageRow = Awaited<ReturnType<typeof selectMessages>>[number]

/**
 * A message as one member sees it. The quoted text is left out if the member
 * joined after the quoted message was sent.
 */
export function present({ message, parent }: MessageRow, fromSeq: number) {
  const { replyToId: _, clientId: __, ...rest } = message
  return {
    ...rest,
    replyTo: parent && parent.seq > fromSeq ? { id: parent.id, body: parent.body } : null,
  }
}
