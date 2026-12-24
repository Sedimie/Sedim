import type { Response } from 'express'

interface Stream {
  res: Response
  userId: string
  sessionId: string
  expiresAt: number
}

const MAX_STREAMS_PER_USER = 20
const MAX_BUFFERED_BYTES = 1024 * 1024
const streams = new Map<string, Set<Stream>>()

function drop(stream: Stream): void {
  const set = streams.get(stream.userId)
  set?.delete(stream)
  if (set && set.size === 0) streams.delete(stream.userId)
  stream.res.end()
}

function write(stream: Stream, chunk: string): void {
  // A client that stopped reading must not grow the server's memory without bound.
  if (stream.expiresAt <= Date.now() || stream.res.writableLength > MAX_BUFFERED_BYTES) drop(stream)
  else stream.res.write(chunk)
}

export function openStream(res: Response, session: { id: string; userId: string; expiresAt: number }): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  const stream: Stream = { res, userId: session.userId, sessionId: session.id, expiresAt: session.expiresAt }
  const set = streams.get(stream.userId) ?? new Set()
  streams.set(stream.userId, set.add(stream))
  if (set.size > MAX_STREAMS_PER_USER) drop(set.values().next().value!)
  res.on('close', () => drop(stream))
}

export function sendEvent(userId: string, event: object): void {
  const chunk = `data: ${JSON.stringify(event)}\n\n`
  for (const stream of streams.get(userId) ?? []) write(stream, chunk)
}

/** Ends the streams of sessions that were logged out. */
export function closeStreams(userId: string, sessionId?: string): void {
  for (const stream of [...(streams.get(userId) ?? [])]) {
    if (!sessionId || stream.sessionId === sessionId) drop(stream)
  }
}

setInterval(() => {
  for (const set of streams.values()) for (const stream of set) write(stream, ': ping\n\n')
}, 25_000).unref()
