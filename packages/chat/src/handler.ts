// src/sedim/chat/handler.ts
// The HTTP API of chat as one function from Request to Response, so every framework can use it.

// #if push
import type { Push } from './push.js'
// #endif
import { ChatError, createChatService, defaultLimits, type ChatServiceConfig } from './service.js'
import type { ChatEvent, ChatFile } from './types.js'

const MAX_BODY_BYTES = 64 * 1024
const MAX_STREAMS_PER_USER = 20
/** How long a stream may go on after signing out, if messages arrive. */
const SESSION_TRUST_MS = 2000
const MAX_WAITING_BYTES = 256 * 1024

export interface ChatConfig extends ChatServiceConfig {
  /** Path the routes are mounted at. */
  basePath: string
  /** Returns the signed-in user of a request, or null. */
  getUserId(request: Request): Promise<string | null>
  // #if push
  /** What the button in the chat turns on and off. Messages go out through it too, unless there is a `notify`. */
  push?: Pick<Push, 'publicKey' | 'set'> & Partial<Pick<Push, 'notify'>>
  // #endif
  /** How often an open stream checks that the user is still signed in. */
  heartbeatMs?: number
}

export type ChatHandler = (request: Request) => Promise<Response>

/** An event as text, made once for all its listeners. */
const lines = new WeakMap<ChatEvent, string>()
function lineOf(event: ChatEvent): string {
  const line = lines.get(event) ?? `data: ${JSON.stringify(event)}\n\n`
  lines.set(event, line)
  return line
}

export function createChatHandler(config: ChatConfig): ChatHandler {
  let { notify } = config
  // #if push
  const viaPush = config.push?.notify
  if (viaPush) notify ??= (to, notice) => viaPush(to, notice)
  // #endif
  const chat = createChatService({ ...config, ...(notify && { notify }) })
  const streams = new Map<string, number>()

  async function events(request: Request, userId: string): Promise<Response> {
    const open = streams.get(userId) ?? 0
    if (open >= MAX_STREAMS_PER_USER) throw new ChatError(429, 'too-many-streams')
    streams.set(userId, open + 1)

    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let unsubscribe = () => {}
    let timer: ReturnType<typeof setInterval> | undefined
    let closed = false

    const close = () => {
      if (closed) return
      closed = true
      clearInterval(timer)
      unsubscribe()
      const left = (streams.get(userId) ?? 1) - 1
      if (left > 0) streams.set(userId, left)
      else streams.delete(userId)
      try {
        controller.close()
      } catch {
        // the browser closed it first
      }
    }
    const write = (text: string) => {
      if (closed) return
      // a browser that cannot keep up would fill the memory. It reconnects and loads what it missed.
      if ((controller.desiredSize ?? 0) <= 0) return close()
      controller.enqueue(encoder.encode(text))
    }

    // Signing out or losing the session must also end streams that are already open. Checking before
    // every event would cost one lookup per member per message, so an answer counts for a moment.
    let checkedAt = Date.now()
    let waiting: string[] | undefined
    const check = async () => {
      checkedAt = Date.now()
      if ((await config.getUserId(request).catch(() => null)) !== userId) close()
    }
    const deliver = (text: string) => {
      if (waiting) return void waiting.push(text)
      if (Date.now() - checkedAt < SESSION_TRUST_MS) return write(text)
      waiting = [text]
      void check().then(() => {
        for (const ready of waiting ?? []) write(ready)
        waiting = undefined
      })
    }

    const body = new ReadableStream<Uint8Array>(
      { start: c => void (controller = c), cancel: close },
      new ByteLengthQueuingStrategy({ highWaterMark: MAX_WAITING_BYTES }),
    )
    request.signal.addEventListener('abort', close)
    try {
      const stop = await config.bus.subscribe(userId, event => deliver(lineOf(event)))
      if (closed) stop()
      else unsubscribe = stop
    } catch (err) {
      close()
      throw err
    }
    // sent after subscribing, so what the browser loads now plus later events leaves nothing out
    write('retry: 2000\nevent: ready\ndata: {}\n\n')
    if (!closed) {
      timer = setInterval(() => {
        write(': still here\n\n')
        void check()
      }, config.heartbeatMs ?? 25_000)
    }
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    })
  }

  async function route(request: Request, userId: string): Promise<unknown> {
    const url = new URL(request.url)
    const path = url.pathname.slice(url.pathname.indexOf(config.basePath) + config.basePath.length)
    const [area, id, action, target] = path.split('/').filter(Boolean).map(decodePart)
    const at = `${request.method} ${[area, id && ':id', action, target && ':target'].filter(Boolean).join('/')}`
    const isUpload = at === 'POST conversations/:id/files'
    const input = request.method === 'GET' || isUpload ? {} : await readJson(request)

    if (area === 'blocks' && config.rules?.blocking === false) throw new ChatError(404, 'not-found')

    switch (at) {
      case 'GET conversations':
        return { me: userId, conversations: await chat.listConversations(userId, readDate(url)) }
      case 'POST conversations':
        return { conversation: await chat.startConversation(userId, input) }
      case 'GET conversations/:id':
        return { conversation: await chat.getConversation(userId, id!) }
      case 'GET conversations/:id/messages': {
        const [after, before] = [readSeq(url, 'after'), readSeq(url, 'before')]
        return { messages: await chat.listMessages(userId, id!, { after, before }) }
      }
      case 'POST conversations/:id/messages':
        return { message: await chat.sendMessage(userId, id!, input) }
      case 'POST conversations/:id/read':
        return chat.markRead(userId, id!, input['seq'])
      case 'POST conversations/:id/typing':
        return chat.typing(userId, id!)
      case 'POST conversations/:id/members':
        return chat.addMember(userId, id!, input['email'])
      case 'DELETE conversations/:id/members/:target':
        return chat.removeMember(userId, id!, target!)
      case 'PATCH messages/:id':
        return { message: await chat.editMessage(userId, id!, input['body']) }
      case 'DELETE messages/:id':
        return { message: await chat.deleteMessage(userId, id!) }
      case 'POST messages/:id/reactions':
        return chat.react(userId, id!, input['emoji'], true)
      case 'DELETE messages/:id/reactions/:target':
        return chat.react(userId, id!, target, false)
      case 'GET search': {
        const conversationId = url.searchParams.get('conversation') ?? undefined
        return chat.search(userId, { text: url.searchParams.get('text'), conversationId, before: readDate(url) })
      }
      case 'POST conversations/:id/files': {
        // the body is the file itself. No other website can send this header, which keeps forged requests out (CSRF)
        const name = request.headers.get('x-file-name')
        if (name === null) throw new ChatError(400, 'file-name-required')
        const max = config.rules?.limits?.fileBytes ?? defaultLimits.fileBytes
        const type = request.headers.get('x-file-type') ?? ''
        return { file: await chat.upload(userId, id!, { name: decodePart(name), type, bytes: () => readBytes(request, max) }) }
      }
      case 'GET files/:id':
        return fileResponse(await chat.download(userId, id!))
      // #if push
      case 'GET push':
      case 'POST push': {
        if (!config.push) throw new ChatError(404, 'not-found')
        if (request.method === 'GET') return { publicKey: config.push.publicKey }
        const problem = await config.push.set(userId, request, input['subscription'], input['on'] !== false)
        if (problem) throw new ChatError(400, problem)
        return
      }
      // #endif
      case 'GET blocks':
        return { blocked: await chat.listBlocked(userId) }
      case 'POST blocks':
        return chat.block(userId, input['userId'])
      case 'DELETE blocks/:id':
        return chat.unblock(userId, id!)
      default:
        throw new ChatError(404, 'not-found')
    }
  }

  return async request => {
    try {
      const userId = await config.getUserId(request)
      if (!userId) throw new ChatError(401, 'unauthorized')
      if (request.method === 'GET' && new URL(request.url).pathname.endsWith(`${config.basePath}/events`)) {
        return await events(request, userId)
      }
      const answer = await route(request, userId)
      return answer instanceof Response ? answer : json(200, answer ?? { ok: true })
    } catch (err) {
      if (err instanceof ChatError) return json(err.status, { error: err.code })
      console.error('[sedim/chat]', err)
      return json(500, { error: 'server-error' })
    }
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function decodePart(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    throw new ChatError(400, 'bad-request')
  }
}

// Only these open in the browser. A page or an SVG from a stranger could run scripts with the reader's login.
const SHOWN = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']

// shortcut: no range requests, needed to seek in long videos
function fileResponse({ file, bytes }: { file: ChatFile; bytes: Uint8Array }): Response {
  const isShown = SHOWN.includes(file.type)
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': isShown ? file.type : 'application/octet-stream',
      'content-disposition': `${isShown ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`,
      'content-length': String(bytes.byteLength),
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
    },
  })
}

function readDate(url: URL): Date | undefined {
  const before = url.searchParams.get('before')
  const date = before === null ? undefined : new Date(before)
  if (date && Number.isNaN(date.getTime())) throw new ChatError(400, 'bad-request')
  return date
}

async function readBytes(request: Request, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > max) {
      await reader?.cancel()
      throw new ChatError(413, 'too-long')
    }
    parts.push(part.value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.byteLength
  }
  return bytes
}

function readSeq(url: URL, name: string): number | undefined {
  const text = url.searchParams.get(name)
  if (text === null) return undefined
  if (!/^\d{1,9}$/.test(text)) throw new ChatError(400, 'bad-request')
  return Number(text)
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  // A form on another website cannot send this type, which keeps forged requests out (CSRF).
  // It cannot send DELETE at all, and that has no body to give a type to.
  if (request.method !== 'DELETE' && !request.headers.get('content-type')?.startsWith('application/json')) throw new ChatError(415, 'json-required')
  const text = new TextDecoder().decode(await readBytes(request, MAX_BODY_BYTES))
  try {
    const value: unknown = JSON.parse(text || '{}')
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // answered below
  }
  throw new ChatError(400, 'bad-json')
}
