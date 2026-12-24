import type { Response } from 'express'
import { eq } from 'drizzle-orm'
import { db } from '../db'
import { conversationMembers } from '../db/schema'
import { loadReplyMap, toMessageView, type MessageRow } from './views'

/** Open server-sent-event connections per user. This runs in one process only. */
const subscribers = new Map<number, Set<Response>>()

export function subscribe(userId: number, res: Response): void {
  let set = subscribers.get(userId)
  if (!set) {
    set = new Set()
    subscribers.set(userId, set)
  }
  set.add(res)
}

export function unsubscribe(userId: number, res: Response): void {
  const set = subscribers.get(userId)
  if (!set) return
  set.delete(res)
  if (set.size === 0) subscribers.delete(userId)
}

/** Sends a message event to every member of the chat who has an open connection, the sender included. */
export async function publishMessage(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  const members = await db
    .select({ userId: conversationMembers.userId, joinSeq: conversationMembers.joinSeq })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, row.conversationId))
  const replies = await loadReplyMap([row])

  for (const member of members) {
    const set = subscribers.get(member.userId)
    if (!set || set.size === 0) continue
    const payload = `data: ${JSON.stringify({ type, message: toMessageView(row, replies, member.joinSeq) })}\n\n`
    for (const res of set) res.write(payload)
  }
}
