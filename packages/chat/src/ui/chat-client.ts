// src/sedim/chat/ui/chat-client.ts
// Typed calls to the chat API, for the browser.

// If you change basePath in config.ts, change it here too. If the API is on another origin,
// it must allow this one with CORS and credentials.
const env = (import.meta as { env?: Record<string, string | undefined> }).env
const API_URL = (typeof process === 'undefined' ? undefined : process.env['NEXT_PUBLIC_API_URL']) ?? env?.['VITE_API_URL'] ?? ''
const BASE = `${API_URL}{{API_BASE_PATH}}`

export interface ChatMessage {
  id: string
  conversationId: string
  seq: number
  senderId: string
  clientId: string
  body: string
  /** The message it answers. No sender and text if you may not see that one. */
  replyTo: { id: string; senderId: string | null; body: string } | null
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

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(BASE + path, {
    method,
    credentials: 'include',
    ...(method !== 'GET' && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
  }).catch(() => {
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
  send: (id: string, body: string, clientId: string, replyTo?: string) =>
    call<{ message: ChatMessage }>('POST', `${at(id)}/messages`, { body, clientId, replyTo }).then(r => r.message),
  edit: (messageId: string, body: string) =>
    call<{ message: ChatMessage }>('PATCH', `/messages/${encodeURIComponent(messageId)}`, { body }).then(r => r.message),
  remove: (messageId: string) =>
    call<{ message: ChatMessage }>('DELETE', `/messages/${encodeURIComponent(messageId)}`).then(r => r.message),
  read: (id: string, seq: number) => call('POST', `${at(id)}/read`, { seq }),
  typing: (id: string) => call('POST', `${at(id)}/typing`),
  addMember: (id: string, email: string) => call('POST', `${at(id)}/members`, { email }),
  removeMember: (id: string, userId: string) => call('DELETE', `${at(id)}/members/${encodeURIComponent(userId)}`),
  blocked: () => call<{ blocked: string[] }>('GET', '/blocks').then(r => r.blocked),
  block: (userId: string) => call('POST', '/blocks', { userId }),
  unblock: (userId: string) => call('DELETE', `/blocks/${encodeURIComponent(userId)}`),
}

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
