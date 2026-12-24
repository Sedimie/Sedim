import type { Response } from 'express'

interface Stream { res: Response, userId: number, sessionId: string, expiresAt: number }

const streams = new Map<number, Set<Stream>>()
const MAX_STREAMS_PER_USER = 20
const MAX_BUFFERED_BYTES = 1_000_000

function close(stream: Stream) {
  const set = streams.get(stream.userId)
  if (!set?.delete(stream)) return
  if (set.size === 0) streams.delete(stream.userId)
  stream.res.end()
}

function write(stream: Stream, chunk: string) {
  if (stream.expiresAt <= Date.now()) return close(stream)
  stream.res.write(chunk)
  // A client that stopped reading must not fill the memory; it reconnects and reloads.
  if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
    close(stream)
    stream.res.destroy()
  }
}

export function openStream(res: Response, userId: number, sessionId: string, expiresAt: number) {
  const stream = { res, userId, sessionId, expiresAt }
  const oldest = streams.get(userId)
  if (oldest && oldest.size >= MAX_STREAMS_PER_USER) close(oldest.values().next().value!)
  const set = streams.get(userId) ?? new Set<Stream>()
  streams.set(userId, set.add(stream))
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
  res.write(': connected\n\n')
  res.on('close', () => close(stream))
}

export function publish(userId: number, event: object) {
  for (const stream of streams.get(userId) ?? []) write(stream, `data: ${JSON.stringify(event)}\n\n`)
}

/** Ends the streams of a session, or of all sessions of the user. */
export function closeStreams(userId: number, sessionId?: string) {
  for (const stream of streams.get(userId) ?? []) {
    if (sessionId === undefined || stream.sessionId === sessionId) close(stream)
  }
}

setInterval(() => {
  for (const set of streams.values()) for (const stream of set) write(stream, ': ping\n\n')
}, 25_000).unref()
