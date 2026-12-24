import type { Response } from 'express'

type Stream = { res: Response; userId: string; sessionId: string; expiresAt: number }

const streams = new Map<string, Set<Stream>>()

export function openStream(stream: Stream): void {
  const { res, userId } = stream
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  })
  res.write(': connected\n\n')
  const own = streams.get(userId) ?? new Set()
  streams.set(userId, own)
  // Keeps one user from holding connections without end.
  if (own.size >= 20) drop(own.values().next().value!)
  own.add(stream)
  res.on('close', () => drop(stream))
}

function drop(stream: Stream): void {
  const own = streams.get(stream.userId)
  if (!own?.delete(stream)) return
  if (own.size === 0) streams.delete(stream.userId)
  stream.res.end()
}

function write(stream: Stream, chunk: string): void {
  // A client that stopped reading is cut off; it loads what it missed when it reconnects.
  if (stream.expiresAt <= Date.now() || stream.res.writableLength > 1_000_000) {
    drop(stream)
    stream.res.destroy()
  } else stream.res.write(chunk)
}

export function send(userId: string, event: object): void {
  for (const stream of streams.get(userId) ?? []) write(stream, `data: ${JSON.stringify(event)}\n\n`)
}

/** Call this whenever sessions end, so their streams end too. */
export function closeStreams(userId: string, sessionId?: string): void {
  for (const stream of streams.get(userId) ?? []) {
    if (!sessionId || stream.sessionId === sessionId) drop(stream)
  }
}

export function closeAllStreams(): void {
  for (const userId of streams.keys()) closeStreams(userId)
}

setInterval(() => {
  for (const own of streams.values()) for (const stream of own) write(stream, ': ping\n\n')
}, 25_000).unref()
