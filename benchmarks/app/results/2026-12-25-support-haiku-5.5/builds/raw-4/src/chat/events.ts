import type { Request, Response } from 'express'

/**
 * Open server-sent event streams, per user. Single process, so an in-memory hub is enough.
 * Each stream remembers its session so logout or revocation can close it.
 */
interface Stream {
  res: Response
  sessionId: string
}

const streams = new Map<number, Set<Stream>>()

export function openStream(req: Request, res: Response, userId: number): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  res.write(': connected\n\n')

  const stream: Stream = { res, sessionId: req.sessionId! }
  let set = streams.get(userId)
  if (!set) {
    set = new Set()
    streams.set(userId, set)
  }
  set.add(stream)

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(heartbeat)
    set!.delete(stream)
    if (set!.size === 0) streams.delete(userId)
  })
}

export function sendToUsers(userIds: number[], event: unknown): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`
  for (const userId of new Set(userIds)) {
    for (const stream of streams.get(userId) ?? []) {
      stream.res.write(payload)
    }
  }
}

/** Ends every event stream that belongs to these sessions (logout, revoke, password reset). */
export function closeStreamsFor(match: { sessionId?: string; userId?: number }): void {
  for (const [userId, set] of streams) {
    if (match.userId !== undefined && userId !== match.userId) continue
    for (const stream of set) {
      if (match.sessionId !== undefined && stream.sessionId !== match.sessionId) continue
      stream.res.end()
      set.delete(stream)
    }
    if (set.size === 0) streams.delete(userId)
  }
}
