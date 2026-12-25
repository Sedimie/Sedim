// src/sedim/notifications/handler.ts
// The HTTP API of notifications as one function from Request to Response, so every framework can use it.

import { NotificationError, type Notifications } from './service.js'

const MAX_BODY = 64 * 1024

export interface HandlerConfig {
  notifications: Notifications
  basePath: string
  /** Returns the signed-in user of a request, or null. */
  getUserId(request: Request): Promise<string | null>
}

export function createNotificationsHandler({ notifications, basePath, getUserId }: HandlerConfig) {
  async function route(request: Request, at: string, url: URL): Promise<unknown> {
    const userId = await getUserId(request)
    if (!userId) throw new NotificationError(401, 'unauthorized')
    const input = request.method === 'GET' ? {} : await readJson(request)

    switch (at) {
      case 'GET ':
        return notifications.list(userId, url.searchParams.get('before') ?? undefined)
      case 'POST /read':
        return notifications.markRead(userId, readWhich(input))
      case 'GET /settings':
        return { settings: await notifications.settings(userId) }
      case 'POST /settings':
        if (typeof input['on'] !== 'boolean') throw new NotificationError(400, 'bad-request')
        return notifications.setSetting(userId, String(input['kind']), String(input['channel']), input['on'])
      // #if push
      case 'GET /push':
        return { publicKey: notifications.push.publicKey }
      case 'POST /push': {
        const problem = await notifications.push.set(userId, request, input['subscription'], input['on'] !== false)
        if (problem) throw new NotificationError(400, problem)
        return
      }
      // #endif
      default:
        throw new NotificationError(404, 'not-found')
    }
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url)
      const path = url.pathname.slice(url.pathname.indexOf(basePath) + basePath.length).replace(/\/$/, '')
      const at = `${request.method} ${path}`
      // #if email
      // opened from an email, maybe on another device, so without signing in. The link itself is the proof
      if (at === 'GET /unsubscribe' || at === 'POST /unsubscribe') {
        const isDone = request.method === 'POST'
        return stopPage(await notifications.unsubscribe(url.searchParams.get('token') ?? '', isDone), isDone)
      }
      // #endif
      return json(200, (await route(request, at, url)) ?? { ok: true })
    } catch (err) {
      if (err instanceof NotificationError) return json(err.status, { error: err.code })
      console.error('[sedim/notifications]', err)
      return json(500, { error: 'server-error' })
    }
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

// #if email
/** Mail programs open links to check them, so the link alone must not stop anything. */
function stopPage(label: string, isDone: boolean): Response {
  const name = label.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  // text/plain, because every framework lets a form of that type through
  const content = isDone
    ? `<p>You get no more emails about "${name}".</p>`
    : `<form method="post" enctype="text/plain"><p>Stop emails about "${name}"?</p><button>Stop these emails</button></form>`
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>Emails</title></head><body style="font-family: sans-serif; max-width: 24rem; margin: 4rem auto; padding: 0 1rem;">${content}</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" } },
  )
}

// #endif
function readWhich({ ids, until }: Record<string, unknown>): { ids: string[] } | { until: Date } {
  if (Array.isArray(ids) && ids.length <= 100 && ids.every(id => typeof id === 'string')) return { ids }
  const date = typeof until === 'string' ? new Date(until) : null
  if (!date || Number.isNaN(date.getTime())) throw new NotificationError(400, 'bad-request')
  return { until: date }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  // a form on another website cannot send this type, which keeps forged requests out (CSRF)
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new NotificationError(415, 'json-required')
  if (Number(request.headers.get('content-length')) > MAX_BODY) throw new NotificationError(413, 'too-long')
  const text = await request.text()
  if (text.length > MAX_BODY) throw new NotificationError(413, 'too-long')
  try {
    const value: unknown = JSON.parse(text || '{}')
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // answered below
  }
  throw new NotificationError(400, 'bad-json')
}
