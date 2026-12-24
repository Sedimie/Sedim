import type { Response } from 'express'

interface Stream {
  res: Response
  userId: string
  sessionId: string
  expiresAt: number
}

const streams = new Set<Stream>()

export function addStream(stream: Stream): void {
  const own = [...streams].filter((s) => s.userId === stream.userId)
  if (own.length >= 20) drop(own[0]!)
  streams.add(stream)
  stream.res.on('close', () => streams.delete(stream))
}

function drop(stream: Stream): void {
  streams.delete(stream)
  stream.res.end()
}

function write(stream: Stream, chunk: string): void {
  // A client that stopped reading is dropped rather than buffered without end.
  if (stream.expiresAt <= Date.now() || stream.res.writableLength > 1_000_000) drop(stream)
  else stream.res.write(chunk)
}

export function send(userId: string, event: unknown): void {
  const chunk = `data: ${JSON.stringify(event)}\n\n`
  for (const stream of streams) if (stream.userId === userId) write(stream, chunk)
}

/** Ends the streams of sessions that were logged out. */
export function closeSessions(sessionIds: string[]): void {
  const ids = new Set(sessionIds)
  for (const stream of streams) if (ids.has(stream.sessionId)) drop(stream)
}

export function closeAll(): void {
  for (const stream of streams) drop(stream)
}

setInterval(() => {
  for (const stream of streams) write(stream, ': ping\n\n')
}, 25_000).unref()
