// src/sedim/chat/node.ts
// Lets servers built on Node's http, such as Express and Fastify, use the chat handler.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebStream } from 'node:stream/web'
import type { ChatHandler } from './handler'

export async function handleNodeRequest(
  handler: ChatHandler,
  req: IncomingMessage & { originalUrl?: string; body?: unknown },
  res: ServerResponse,
): Promise<void> {
  const gone = new AbortController()
  res.on('close', () => gone.abort())

  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value))
  const init: RequestInit & { duplex?: 'half' } = { method: req.method ?? 'GET', headers, signal: gone.signal }
  if (init.method !== 'GET' && init.method !== 'HEAD') {
    // a body parser may have read the stream already
    if (req.body !== undefined) init.body = JSON.stringify(req.body)
    else Object.assign(init, { body: Readable.toWeb(req), duplex: 'half' })
  }

  const request = new Request(new URL(req.originalUrl ?? req.url ?? '/', 'http://localhost'), init)
  const response = await handler(request)
  // a refused request may not have been read, and its sender waits until the server takes it
  if (request.body && !request.bodyUsed) request.body.pipeTo(new WritableStream()).catch(() => {})
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) return void res.end()
  Readable.fromWeb(response.body as NodeWebStream)
    .on('error', () => res.destroy())
    .pipe(res)
}
