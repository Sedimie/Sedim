// src/sedim/uploads/handler.ts
// The HTTP API of uploads as one function from Request to Response, so every framework can use it.

import type { FileStore } from './files.js'
import { toView, UploadError, type Uploads } from './service.js'
import type { DirectStore, UploadedFile } from './types.js'

const MAX_JSON = 16 * 1024
/** How long a browser keeps a file, or the address of one. Shorter than such an address works, see s3.ts. */
const CACHE = 'private, max-age=240'

export interface HandlerConfig {
  uploads: Uploads
  store: FileStore & Partial<DirectStore>
  basePath: string
  /** Returns the signed-in user of a request, or null. */
  getUserId(request: Request): Promise<string | null>
}

export function createUploadsHandler({ uploads, store, basePath, getUserId }: HandlerConfig) {
  async function route(request: Request): Promise<unknown> {
    const url = new URL(request.url)
    const [id = '', action, ...rest] = url.pathname.slice(url.pathname.indexOf(basePath) + basePath.length).split('/').filter(Boolean)
    const at = `${request.method} ${[id && ':id', action, ...rest].filter(Boolean).join('/')}`
    const userId = await getUserId(request)
    // the only one that a visitor without a login may use. canRead in kinds.ts decides
    if (at === 'GET :id') return send(await uploads.readable(userId, id), request)
    if (!userId) throw new UploadError(401, 'unauthorized')

    switch (at) {
      case 'GET ': {
        const { files, next } = await uploads.list(userId, { kind: url.searchParams.get('kind') ?? undefined, before: url.searchParams.get('before') ?? undefined })
        return { files: files.map(toView), next }
      }
      case 'POST ': {
        const { kind, name, type, size } = await readJson(request)
        if (typeof kind !== 'string' || typeof name !== 'string' || typeof type !== 'string' || typeof size !== 'number') throw new UploadError(400, 'bad-request')
        const { file, direct } = await uploads.start(userId, { kind, name, type, size })
        return { file: toView(file), direct }
      }
      // other websites cannot send PUT or DELETE without the permission of this one (CSRF)
      case 'PUT :id':
        return uploads.receive(userId, id, max => readBytes(request, max))
      case 'POST :id/done':
        await readJson(request)
        return { file: toView(await uploads.finish(userId, id)) }
      case 'DELETE :id':
        return uploads.remove(userId, id)
      default:
        throw new UploadError(404, 'not-found')
    }
  }

  async function send(file: UploadedFile, request: Request): Promise<Response> {
    const isShown = SHOWN.test(file.type)
    const type = isShown ? file.type : 'application/octet-stream'
    const disposition = `${isShown ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}`
    if (store.getUrl) return new Response(null, { status: 302, headers: { location: await store.getUrl(file.id, { type, disposition }), 'cache-control': CACHE } })

    const bytes = await uploads.bytes(file.id)
    const range = readRange(request.headers.get('range'), bytes.byteLength)
    const part = range ? bytes.subarray(range[0], range[1] + 1) : bytes
    return new Response(part as Uint8Array<ArrayBuffer>, {
      status: range ? 206 : 200,
      headers: {
        'content-type': type,
        'content-disposition': disposition,
        'content-length': String(part.byteLength),
        'accept-ranges': 'bytes',
        ...(range && { 'content-range': `bytes ${range[0]}-${range[1]}/${bytes.byteLength}` }),
        // no scripts. A video in a tab of its own is loaded once more by the page around it, so that needs the origin
        'content-security-policy': "default-src 'none'; media-src 'self'; sandbox allow-same-origin",
        'x-content-type-options': 'nosniff',
        'cache-control': CACHE,
      },
    })
  }

  return async (request: Request): Promise<Response> => {
    try {
      const answer = await route(request)
      return answer instanceof Response ? answer : json(200, answer ?? { ok: true })
    } catch (err) {
      if (err instanceof UploadError) return json(err.status, { error: err.code })
      console.error('[sedim/uploads]', err)
      return json(500, { error: 'server-error' })
    }
  }
}

// Only these open in the browser. A page or an SVG from a stranger could run scripts with the reader's login.
const SHOWN = /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm)|audio\/(mpeg|mp4|ogg|wav|webm))$/

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

/** The first and the last byte. Safari plays no video without this. Null for the whole file. */
function readRange(header: string | null, size: number): [number, number] | null {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? []
  if (!from && !to) return null
  const start = from ? Number(from) : Math.max(0, size - Number(to))
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1
  return start <= end ? [start, end] : null
}

// shortcut: a file on disk is held in memory while it goes in or out, use S3 for files over about 50 MB
async function readBytes(request: Request, max: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > max) {
      await reader?.cancel()
      throw new UploadError(413, 'file-too-big')
    }
    parts.push(part.value)
  }
  return Buffer.concat(parts)
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  // a form on another website cannot send this type, which keeps forged requests out (CSRF)
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new UploadError(415, 'json-required')
  const text = new TextDecoder().decode(await readBytes(request, MAX_JSON))
  try {
    const value: unknown = JSON.parse(text || '{}')
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // answered below
  }
  throw new UploadError(400, 'bad-json')
}
