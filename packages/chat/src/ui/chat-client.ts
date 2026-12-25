// src/sedim/chat/ui/chat-client.ts
// Typed calls to the chat API, for the browser.

// If you change basePath in config.ts, change it here too. If the API is on another origin,
// it must allow this one with CORS and credentials.
const env = (import.meta as { env?: Record<string, string | undefined> }).env
const API_URL = (typeof process === 'undefined' ? undefined : process.env['NEXT_PUBLIC_API_URL']) ?? env?.['VITE_API_URL'] ?? ''
const BASE = `${API_URL}{{API_BASE_PATH}}`

export interface ChatFile {
  id: string
  name: string
  type: string
  /** In bytes. */
  size: number
}

export interface ChatMessage {
  id: string
  conversationId: string
  seq: number
  senderId: string
  clientId: string
  body: string
  /** The message it answers. No sender and text if you may not see that one. */
  replyTo: { id: string; senderId: string | null; body: string } | null
  files: ChatFile[]
  reactions: { emoji: string; userIds: string[] }[]
  createdAt: string
  editedAt: string | null
  deletedAt: string | null
}

export interface ChatMember {
  userId: string
  name: string
  role: 'owner' | 'member'
  lastReadSeq: number
}

export interface ChatConversation {
  id: string
  title: string | null
  isDirect: boolean
  /** Only the owner writes. */
  announcement: boolean
  lastSeq: number
  updatedAt: string
  unread: number
  members: ChatMember[]
  lastMessage: ChatMessage | null
}

export type ChatEvent =
  | { type: 'message'; message: ChatMessage }
  | { type: 'message-changed'; message: ChatMessage }
  | { type: 'reaction'; conversationId: string; messageId: string; userId: string; emoji: string; on: boolean }
  | { type: 'read'; conversationId: string; userId: string; seq: number }
  | { type: 'typing'; conversationId: string; userId: string }
  | { type: 'conversation'; conversationId: string }
  | { type: 'left'; conversationId: string }

export class ChatRequestError extends Error {
  /** `code` is 'network-error' when the server could not be reached. */
  constructor(public code: string) {
    super(code)
  }
}

const call = <T>(method: string, path: string, body?: unknown): Promise<T> =>
  request(path, {
    method,
    ...(method !== 'GET' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  })

async function request<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch(BASE + path, { credentials: 'include', ...init }).catch(() => {
    throw new ChatRequestError('network-error')
  })
  const answer = await response.json().catch(() => ({}))
  if (!response.ok) throw new ChatRequestError(answer.error ?? 'server-error')
  return answer as T
}

const at = (id: string) => `/conversations/${encodeURIComponent(id)}`

export const chatApi = {
  events: () => new EventSource(`${BASE}/events`, { withCredentials: true }),
  /** 50 at a time, newest activity first. Pass the `updatedAt` of the last one for the next page. */
  conversations: (before?: string) =>
    call<{ me: string; conversations: ChatConversation[] }>('GET', `/conversations${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  conversation: (id: string) => call<{ conversation: ChatConversation }>('GET', at(id)).then(r => r.conversation),
  /** One email without a title opens a one-to-one conversation. */
  start: (emails: string[], title?: string, announcement?: boolean) =>
    call<{ conversation: ChatConversation }>('POST', '/conversations', { emails, title, announcement }).then(r => r.conversation),
  messages: (id: string, before?: number) =>
    call<{ messages: ChatMessage[] }>('GET', `${at(id)}/messages${before === undefined ? '' : `?before=${before}`}`).then(r => r.messages),
  /** Safe to repeat with the same clientId. */
  send: (id: string, body: string, clientId: string, replyTo?: string, files?: string[]) =>
    call<{ message: ChatMessage }>('POST', `${at(id)}/messages`, { body, clientId, replyTo, files }).then(r => r.message),
  edit: (messageId: string, body: string) =>
    call<{ message: ChatMessage }>('PATCH', `/messages/${encodeURIComponent(messageId)}`, { body }).then(r => r.message),
  remove: (messageId: string) =>
    call<{ message: ChatMessage }>('DELETE', `/messages/${encodeURIComponent(messageId)}`).then(r => r.message),
  react: (messageId: string, emoji: string, on: boolean) => {
    const path = `/messages/${encodeURIComponent(messageId)}/reactions`
    return on ? call('POST', path, { emoji }) : call('DELETE', `${path}/${encodeURIComponent(emoji)}`)
  },
  /** Stores a file. Send its id with the next message. */
  upload: (id: string, file: File) =>
    request<{ file: ChatFile }>(`${at(id)}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name), 'x-file-type': file.type },
      body: file,
    }).then(r => r.file),
  /** For the src of an image, or the href of a download. */
  fileUrl: (fileId: string) => `${BASE}/files/${encodeURIComponent(fileId)}`,
  /** Newest first. Pass `next` as `before` for older ones. */
  search: (text: string, options: { conversation?: string; before?: string } = {}) =>
    call<{ messages: ChatMessage[]; next: string | null }>('GET', `/search?${new URLSearchParams({ text, ...options })}`),
  read: (id: string, seq: number) => call('POST', `${at(id)}/read`, { seq }),
  typing: (id: string) => call('POST', `${at(id)}/typing`),
  addMember: (id: string, email: string) => call('POST', `${at(id)}/members`, { email }),
  removeMember: (id: string, userId: string) => call('DELETE', `${at(id)}/members/${encodeURIComponent(userId)}`),
  blocked: () => call<{ blocked: string[] }>('GET', '/blocks').then(r => r.blocked),
  block: (userId: string) => call('POST', '/blocks', { userId }),
  unblock: (userId: string) => call('DELETE', `/blocks/${encodeURIComponent(userId)}`),
}

// #if push
export type PushState = 'on' | 'off' | 'blocked' | 'unsupported'

const browserPush = async () => (await navigator.serviceWorker.register('/chat-sw.js')).pushManager

export async function pushState(): Promise<PushState> {
  // on iPhones it exists only after the site was added to the home screen
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) return 'unsupported'
  if (Notification.permission === 'denied') return 'blocked'
  const subscription = await (await browserPush()).getSubscription()
  if (!subscription) return 'off'
  await call('POST', '/push', { subscription }) // the server forgets it at sign-out
  return 'on'
}

/** Has to run on a click, because the browser asks for permission. */
export async function setPush(on: boolean): Promise<PushState> {
  const push = await browserPush()
  const known = await push.getSubscription()
  if (known) {
    // also before turning it on: it may be from an older key
    await call('POST', '/push', { subscription: known, on: false })
    await known.unsubscribe()
  }
  if (!on) return 'off'
  if ((await Notification.requestPermission()) !== 'granted') return pushState()
  const { publicKey } = await call<{ publicKey: string }>('GET', '/push')
  const subscription = await push.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  await call('POST', '/push', { subscription })
  return 'on'
}
// #endif

const version = (m: ChatMessage) => `${m.deletedAt ? 1 : 0}${m.editedAt ?? ''}`

/** Adds messages by number. An answer that arrives late cannot undo a newer edit. */
export function mergeMessages(known: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const last = known.at(-1)
  const first = incoming[0]
  // more was missed than one page holds: keep the new page, older ones load on scrolling up
  if (last && first && incoming.length > 1 && first.seq > last.seq + 1) return incoming
  const all = new Map(known.map(m => [m.seq, m]))
  for (const message of incoming) {
    const old = all.get(message.seq)
    if (!old || version(message) >= version(old)) all.set(message.seq, message)
  }
  return [...all.values()].sort((a, b) => a.seq - b.seq)
}

/** Adds or takes back one person's reaction. */
export function withReaction(m: ChatMessage, userId: string, emoji: string, on: boolean): ChatMessage {
  const known = m.reactions.some(r => r.emoji === emoji) ? m.reactions : [...m.reactions, { emoji, userIds: [] }]
  const reactions = known.map(r => {
    if (r.emoji !== emoji) return r
    const others = r.userIds.filter(id => id !== userId)
    return { emoji, userIds: on ? [...others, userId] : others }
  })
  return { ...m, reactions: reactions.filter(r => r.userIds.length > 0) }
}

/** Moves a member's read mark forward. Events can arrive out of order, so it never moves back. */
export function withRead(c: ChatConversation, me: string, userId: string, seq: number): ChatConversation {
  const members = c.members.map(m => (m.userId === userId ? { ...m, lastReadSeq: Math.max(m.lastReadSeq, seq) } : m))
  const mine = members.find(m => m.userId === me)?.lastReadSeq ?? 0
  return { ...c, members, unread: Math.max(0, c.lastSeq - mine) }
}

/** Puts a new or changed message into the list of conversations. */
export function withMessage(c: ChatConversation, me: string, message: ChatMessage, isNew: boolean): ChatConversation {
  const latest = message.seq >= c.lastSeq ? { ...c, lastMessage: message, lastSeq: message.seq } : c
  if (!isNew) return latest
  const updatedAt = message.createdAt > c.updatedAt ? message.createdAt : c.updatedAt
  // whoever answers has read what came before, and the server sends no separate read event for it
  return withRead({ ...latest, updatedAt }, me, message.senderId, message.seq)
}

export const newClientId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
