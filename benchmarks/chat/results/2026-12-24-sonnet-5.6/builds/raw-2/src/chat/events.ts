// Server-sent events. The open streams live in memory: this works for one server process.
import type { Response } from 'express'
import { and, eq, gt } from 'drizzle-orm'
import { db } from '../db/index'
import { sessions } from '../sedim/auth/schema'

const HEARTBEAT_MS = 25_000
/** A client that reads this far behind is dropped. It reconnects and fetches what it missed. */
const MAX_BUFFERED_BYTES = 1_000_000
const MAX_STREAMS_PER_USER = 20

interface Stream { res: Response; sessionId: string }

const streams = new Map<string, Set<Stream>>()

/** A stream outlives its request, so logout and password reset have to be checked again. */
async function sessionAlive(sessionId: string): Promise<boolean> {
  const rows = await db.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.id, sessionId), gt(sessions.expiresAt, new Date())))
  return rows.length > 0
}

function remove(userId: string, stream: Stream): void {
  const own = streams.get(userId)
  own?.delete(stream)
  if (own?.size === 0) streams.delete(userId)
}

async function write(userId: string, stream: Stream, chunk: string): Promise<void> {
  if (!(await sessionAlive(stream.sessionId))) {
    remove(userId, stream)
    stream.res.end()
  } else if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
    remove(userId, stream)
    stream.res.destroy()
  } else if (!stream.res.writableEnded && !stream.res.destroyed) {
    stream.res.write(chunk)
  }
}

export function openStream(userId: string, sessionId: string, res: Response): void {
  const own = streams.get(userId) ?? new Set<Stream>()
  streams.set(userId, own)
  // the oldest one makes room
  if (own.size >= MAX_STREAMS_PER_USER) {
    const oldest = own.values().next().value!
    own.delete(oldest)
    oldest.res.end()
  }
  const stream = { res, sessionId }
  own.add(stream)

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')

  const heartbeat = setInterval(() => {
    write(userId, stream, ': ping\n\n').catch(console.error)
  }, HEARTBEAT_MS)
  res.on('close', () => {
    clearInterval(heartbeat)
    remove(userId, stream)
  })
}

export async function publish(userId: string, event: unknown): Promise<void> {
  const chunk = `data: ${JSON.stringify(event)}\n\n`
  for (const stream of [...(streams.get(userId) ?? [])]) await write(userId, stream, chunk)
}
