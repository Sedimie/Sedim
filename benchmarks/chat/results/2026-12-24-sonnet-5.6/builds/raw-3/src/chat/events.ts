import type { Response } from 'express'
import { and, eq, gt, inArray, lt } from 'drizzle-orm'
import { db } from '../db/index'
import { sessions } from '../sedim/auth/schema'
import { members } from './schema'
import { messageRenderer, type MessageRow } from './messages'

interface Stream { res: Response; sessionId: string }

const HEARTBEAT_MS = 20_000
/** A client that reads this far behind is dropped. It reconnects and fetches what it missed. */
const MAX_BUFFERED_BYTES = 1024 * 1024

// in memory: there is one server process
const streams = new Map<string, Set<Stream>>()

export function openStream(res: Response, userId: string, sessionId: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  })
  res.write(': connected\n\n')

  const stream: Stream = { res, sessionId }
  const own = streams.get(userId) ?? new Set()
  streams.set(userId, own.add(stream))
  res.on('close', () => {
    own.delete(stream)
    if (own.size === 0 && streams.get(userId) === own) streams.delete(userId)
  })
}

function write({ res }: Stream, chunk: string): void {
  if (res.writableEnded || res.destroyed) return
  if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy()
  else res.write(chunk)
}

/** A stream outlives its request, so check again that nobody has logged out or revoked the session. */
async function stillLoggedIn(list: Stream[]): Promise<Stream[]> {
  if (list.length === 0) return []
  const rows = await db.select({ id: sessions.id }).from(sessions)
    .where(and(inArray(sessions.id, list.map(s => s.sessionId)), gt(sessions.expiresAt, new Date())))
  const valid = new Set(rows.map(r => r.id))
  return list.filter(s => {
    if (valid.has(s.sessionId)) return true
    s.res.end()
    return false
  })
}

/** Sends a message to everyone who is a member now and may see it. */
export async function publish(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  const audience = await db.select().from(members)
    .where(and(eq(members.conversationId, row.conversationId), lt(members.joinedSeq, row.seq)))
  const joinedSeq = new Map(audience.map(m => [m.userId, m.joinedSeq]))
  const connected = audience.flatMap(m => [...(streams.get(m.userId) ?? [])].map(stream => ({ ...stream, userId: m.userId })))
  const live = new Set((await stillLoggedIn(connected)).map(s => s.res))
  const render = await messageRenderer([row])
  for (const s of connected) {
    if (live.has(s.res)) write(s, `data: ${JSON.stringify({ type, message: render(row, joinedSeq.get(s.userId)!) })}\n\n`)
  }
}

setInterval(() => {
  stillLoggedIn([...streams.values()].flatMap(set => [...set]))
    .then(live => live.forEach(s => write(s, ': ping\n\n')))
    .catch(console.error)
}, HEARTBEAT_MS).unref()
