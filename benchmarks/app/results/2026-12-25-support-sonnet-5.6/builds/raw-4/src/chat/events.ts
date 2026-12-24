import type { Response } from 'express'

export interface Stream {
  userId: string
  sessionId: string
  res: Response
}

const streams = new Set<Stream>()
const MAX_PER_USER = 20
const MAX_BUFFERED = 1024 * 1024

function drop(stream: Stream): void {
  streams.delete(stream)
  stream.res.end()
}

function write(stream: Stream, chunk: string): void {
  // A client that stopped reading is disconnected rather than buffered forever.
  if (stream.res.writableLength > MAX_BUFFERED) {
    streams.delete(stream)
    stream.res.destroy()
    return
  }
  stream.res.write(chunk)
}

export function openStream(userId: string, sessionId: string, res: Response): void {
  const own = [...streams].filter((s) => s.userId === userId)
  if (own.length >= MAX_PER_USER) drop(own[0]!)
  const stream = { userId, sessionId, res }
  streams.add(stream)
  res.on('close', () => streams.delete(stream))
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
  res.write(': connected\n\n')
}

export function send(userId: string, event: object): void {
  const chunk = `data: ${JSON.stringify(event)}\n\n`
  for (const stream of streams) if (stream.userId === userId) write(stream, chunk)
}

export function closeStreams(match: (stream: Stream) => boolean): void {
  for (const stream of streams) if (match(stream)) drop(stream)
}

setInterval(() => {
  for (const stream of streams) write(stream, ': ping\n\n')
}, 25_000).unref()
