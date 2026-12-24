// Server-sent events. Connections live in memory: the app runs as one process.
import type { Response } from 'express'
import { eq } from 'drizzle-orm'
import { db } from '../db/index'
import { sessions } from '../sedim/auth/schema'
import { members } from './schema'
import { present, type MessageRow } from './messages'

interface Connection {
  res: Response
  sessionId: string
}

const HEARTBEAT_MS = 25_000
/** A client that reads this far behind is dropped. It reconnects and reloads. */
const MAX_BUFFERED_BYTES = 1024 * 1024

const connections = new Map<string, Set<Connection>>()

export function subscribe(userId: string, sessionId: string, res: Response): void {
  const connection = { res, sessionId }
  const own = connections.get(userId) ?? new Set()
  connections.set(userId, own.add(connection))
  res.on('close', () => {
    own.delete(connection)
    if (own.size === 0 && connections.get(userId) === own) connections.delete(userId)
  })
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
}

/** Logging out or resetting the password must also end the open streams. */
async function isLive({ res, sessionId }: Connection): Promise<boolean> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId))
  if (session && session.expiresAt.getTime() > Date.now()) return true
  res.end()
  return false
}

async function send(connection: Connection, chunk: string): Promise<void> {
  if (!(await isLive(connection))) return
  const { res } = connection
  if (res.writableEnded || res.destroyed) return
  if (res.writableLength > MAX_BUFFERED_BYTES) res.destroy()
  else res.write(chunk)
}

/** Sends a stored message to every member who can see it. Never throws: it is saved already. */
export async function publish(type: 'message' | 'message-changed', row: MessageRow): Promise<void> {
  try {
    const recipients = await db.select().from(members).where(eq(members.conversationId, row.message.conversationId))
    for (const { userId, fromSeq } of recipients) {
      if (row.message.seq <= fromSeq) continue
      const own = connections.get(userId)
      if (!own) continue
      const chunk = `data: ${JSON.stringify({ type, message: present(row, fromSeq) })}\n\n`
      for (const connection of own) await send(connection, chunk)
    }
  } catch (err) {
    console.error(err)
  }
}

setInterval(() => {
  for (const own of connections.values()) {
    for (const connection of own) send(connection, ': ping\n\n').catch(console.error)
  }
}, HEARTBEAT_MS).unref()
