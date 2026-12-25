// src/sedim/notifications/ui/notifications-client.ts
// Typed calls to the API of notifications, for the browser.

// #if push
import { readPush, switchPush } from './push-client'
// #endif

// If you change basePath in config.ts, change it here too. If the API is on another origin,
// it must allow this one with CORS and credentials.
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
const API_URL = (typeof process === 'undefined' ? undefined : process.env['NEXT_PUBLIC_API_URL']) ?? env?.['VITE_API_URL'] ?? ''
const BASE = `${API_URL}{{API_BASE_PATH}}`

export interface Notification {
  id: string
  kind: string
  title: string
  body: string
  url: string | null
  createdAt: string
  readAt: string | null
}
export type Channel = 'inbox' | 'email' | 'push'
export interface KindSettings {
  kind: string
  label: string
  /** These cannot be turned off. */
  required: boolean
  channels: { channel: Channel; isOn: boolean }[]
}

export class NotificationsRequestError extends Error {
  /** `code` is 'network-error' when the server could not be reached. */
  constructor(public code: string) {
    super(code)
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(BASE + path, {
    method,
    credentials: 'include',
    // a click marks something as read and leaves the page at the same moment
    keepalive: method === 'POST',
    ...(method === 'POST' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  }).catch(() => {
    throw new NotificationsRequestError('network-error')
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) throw new NotificationsRequestError(answer.error ?? 'server-error')
  return answer as T
}

export const notificationsApi = {
  /** 30 at a time, the newest first. Pass `next` as `before` for older ones. */
  list: (before?: string) =>
    call<{ notifications: Notification[]; unread: number; next: string | null }>('GET', before ? `?before=${encodeURIComponent(before)}` : ''),
  read: (id: string) => call('POST', '/read', { ids: [id] }),
  /** Everything up to this one, so what arrived since then stays unread. */
  readUntil: (createdAt: string) => call('POST', '/read', { until: createdAt }),
  settings: () => call<{ settings: KindSettings[] }>('GET', '/settings').then(r => r.settings),
  set: (kind: string, channel: Channel, on: boolean) => call('POST', '/settings', { kind, channel, on }),
}

// #if push
export type { PushState } from './push-client'
export const pushState = () => readPush(call)
/** Has to run on a click, because the browser asks for permission. */
export const setPush = (on: boolean) => switchPush(call, on)
// #endif
