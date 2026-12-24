import type { Response } from 'express'

interface Stream {
  res: Response
  userId: string
  sessionId: string
  expiresAt: number
}

const streams = new Map<string, Set<Stream>>() // by user id

function drop(stream: Stream): void {
  const set = streams.get(stream.userId)
  set?.delete(stream)
  if (set?.size === 0) streams.delete(stream.userId)
  stream.res.end()
}

function write(stream: Stream, chunk: string): void {
  // Drop expired sessions, and clients that stopped reading.
  if (stream.expiresAt <= Date.now() || stream.res.writableLength > 1_000_000) return drop(stream)
  stream.res.write(chunk)
}

export function subscribe(res: Response, userId: string, sessionId: string, expiresAt: number): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  const stream = { res, userId, sessionId, expiresAt }
  const set = streams.get(userId) ?? new Set<Stream>()
  streams.set(userId, set.add(stream))
  if (set.size > 20) drop(set.values().next().value!)
  res.on('close', () => drop(stream))
}

export function publish(userId: string, event: object): void {
  for (const stream of streams.get(userId) ?? []) write(stream, `data: ${JSON.stringify(event)}\n\n`)
}

/** Ends the streams of a user: those of one session, or all of them. */
export function disconnect(userId: string, sessionId?: string): void {
  for (const stream of streams.get(userId) ?? []) {
    if (!sessionId || stream.sessionId === sessionId) drop(stream)
  }
}

export function disconnectAll(): void {
  for (const userId of streams.keys()) disconnect(userId)
}

setInterval(() => {
  for (const set of streams.values()) for (const stream of set) write(stream, ': ping\n\n')
}, 25_000).unref()
