import type { Response } from 'express'

interface Stream {
  userId: string
  sessionId: string
  expiresAt: number
  res: Response
}

const streams = new Set<Stream>()

export function openStream(stream: Stream) {
  const { res } = stream
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  streams.add(stream)
  res.on('close', () => streams.delete(stream))
}

export function closeStreams(match: (stream: Stream) => boolean) {
  for (const stream of streams) {
    if (!match(stream)) continue
    streams.delete(stream)
    stream.res.end()
  }
}

function write(stream: Stream, chunk: string) {
  // Drop clients that stopped reading; the app reconnects and reloads.
  if (stream.res.writableLength > 1_000_000) stream.res.destroy()
  else stream.res.write(chunk)
}

const closeExpired = () => closeStreams((stream) => stream.expiresAt <= Date.now())

export function sendEvent(userId: string, event: object) {
  closeExpired()
  for (const stream of streams) {
    if (stream.userId === userId) write(stream, `data: ${JSON.stringify(event)}\n\n`)
  }
}

// Keeps proxies and phone networks from cutting quiet connections.
setInterval(() => {
  closeExpired()
  for (const stream of streams) write(stream, ': ping\n\n')
}, 25_000).unref()
