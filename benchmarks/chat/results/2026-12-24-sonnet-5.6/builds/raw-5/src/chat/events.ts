// Open server-sent event streams. They live in memory: the app runs as one process.
import type { Response } from 'express'
import { and, gt, inArray } from 'drizzle-orm'
import { db } from '../db'
import { sessions } from '../sedim/auth/schema'

interface Stream {
  res: Response
  sessionId: string
}

const HEARTBEAT_MS = 25_000
/** A client that reads too slowly is disconnected, so it cannot fill up the memory. */
const MAX_BUFFERED_BYTES = 1024 * 1024

const streams = new Map<string, Set<Stream>>()

export function openStream(userId: string, sessionId: string, res: Response): void {
  // the client went away while the session was being checked: 'close' has already fired
  if (res.destroyed) return

  const stream = { res, sessionId }
  const own = streams.get(userId) ?? new Set<Stream>()
  streams.set(userId, own.add(stream))
  res.on('close', () => {
    own.delete(stream)
    if (own.size === 0 && streams.get(userId) === own) streams.delete(userId)
  })
  res.on('error', () => res.destroy())

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
}

/** Writes to each stream whose session still exists. Logout and password reset end the others. */
async function send(targets: { stream: Stream; chunk: string }[]): Promise<void> {
  if (targets.length === 0) return
  try {
    const ids = [...new Set(targets.map(t => t.stream.sessionId))]
    const rows = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(inArray(sessions.id, ids), gt(sessions.expiresAt, new Date())))
    const live = new Set(rows.map(r => r.id))

    for (const { stream: { res, sessionId }, chunk } of targets) {
      if (res.destroyed || res.writableEnded) continue
      if (!live.has(sessionId)) res.end()
      else if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy()
      else res.write(chunk)
    }
  } catch (err) {
    // the change is saved already: make the clients reconnect and load it
    console.error(err)
    for (const { stream } of targets) stream.res.destroy()
  }
}

export function publish(events: { userId: string; event: unknown }[]): Promise<void> {
  return send(events.flatMap(({ userId, event }) => {
    const chunk = `data: ${JSON.stringify(event)}\n\n`
    return [...(streams.get(userId) ?? [])].map(stream => ({ stream, chunk }))
  }))
}

setInterval(() => {
  const all = [...streams.values()].flatMap(set => [...set])
  void send(all.map(stream => ({ stream, chunk: ': ping\n\n' })))
}, HEARTBEAT_MS).unref()
