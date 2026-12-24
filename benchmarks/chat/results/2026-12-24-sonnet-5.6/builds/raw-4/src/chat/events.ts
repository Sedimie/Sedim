// Server-sent events. Connections live in memory, which is enough for one server process.
import type { Response } from 'express'
import { and, gt, inArray } from 'drizzle-orm'
import { db } from '../db/index'
import { sessions } from '../sedim/auth/schema'

interface Connection {
  res: Response
  sessionId: string
}

const HEARTBEAT_MS = 25_000
/** A client that falls this far behind is disconnected. It can reconnect and fetch what it missed. */
const MAX_BUFFERED_BYTES = 1024 * 1024

const connections = new Map<string, Set<Connection>>()

export function connect(userId: string, sessionId: string, res: Response): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  const connection = { res, sessionId }
  const own = connections.get(userId) ?? new Set()
  connections.set(userId, own.add(connection))
  res.on('close', () => {
    own.delete(connection)
    if (own.size === 0 && connections.get(userId) === own) connections.delete(userId)
  })
}

/** Ends the streams whose session is over (logout, revocation, password reset, expiry). */
async function stillLoggedIn(list: Connection[]): Promise<Connection[]> {
  if (list.length === 0) return []
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(inArray(sessions.id, list.map(c => c.sessionId)), gt(sessions.expiresAt, new Date())))
  const live = new Set(rows.map(r => r.id))
  return list.filter(c => {
    if (live.has(c.sessionId)) return true
    c.res.end()
    return false
  })
}

function write({ res }: Connection, chunk: string): void {
  if (res.writableEnded || res.destroyed) return
  if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy()
  else res.write(chunk)
}

// Deliveries run one after another, so events arrive in the order they were published.
let queue: Promise<void> = Promise.resolve()

/** Sends each user their own version of an event. */
export function publish(events: { userId: string; event: unknown }[]): void {
  queue = queue.then(async () => {
    const targets = events.flatMap(({ userId, event }) =>
      [...(connections.get(userId) ?? [])].map(connection => ({ connection, event })),
    )
    try {
      const live = new Set(await stillLoggedIn(targets.map(t => t.connection)))
      for (const { connection, event } of targets) {
        if (live.has(connection)) write(connection, `data: ${JSON.stringify(event)}\n\n`)
      }
    } catch (err) {
      console.error(err)
      // an event was lost: make these clients reconnect and fetch again
      for (const { connection } of targets) connection.res.end()
    }
  })
}

setInterval(() => {
  const all = [...connections.values()].flatMap(set => [...set])
  stillLoggedIn(all)
    .then(live => live.forEach(c => write(c, ': ping\n\n')))
    .catch(console.error)
}, HEARTBEAT_MS).unref()
