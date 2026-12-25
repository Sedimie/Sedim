// src/sedim/chat/ui/use-chat.ts
// All chat state for one page. Build your own screen on it, or use <Chat /> from Chat.tsx.

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { type ChatConversation, type ChatEvent, type ChatMessage, chatApi, ChatRequestError, mergeMessages, newClientId, withMessage, withReaction, withRead } from './chat-client'

const PAGE_SIZE = 50
const TYPING_MS = 4000

const newestFirst = (list: ChatConversation[]) => [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

/** A message that is on its way, or that did not arrive. */
export interface OutgoingMessage {
  clientId: string
  conversationId: string
  body: string
  replyTo?: string | undefined
  files?: File[] | undefined
  /** Ids of the files that have arrived, so a second try does not send them again. */
  uploaded?: string[]
  /** Why it was not sent. Undefined while sending. */
  error?: string
}

export type ChatStatus = 'connecting' | 'online' | 'signed-out'

export function useChat() {
  const [status, setStatus] = useState<ChatStatus>('connecting')
  const [me, setMe] = useState('')
  const [conversations, setConversations] = useState<ChatConversation[]>([])
  const [hasMoreConversations, setHasMoreConversations] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>({})
  const [outgoing, setOutgoing] = useState<OutgoingMessage[]>([])
  const [typing, setTyping] = useState<Record<string, string[]>>({})

  // what the event handlers read, because they outlive a render
  const now = useRef({ activeId, messages, conversations, me })
  now.current = { activeId, messages, conversations, me }
  // the highest message number loaded per conversation. Several events can arrive before one render.
  const highest = useRef(new Map<string, number>())
  const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const typedAt = useRef(0)

  const add = useCallback((conversationId: string, incoming: ChatMessage[]) => {
    highest.current.set(conversationId, Math.max(highest.current.get(conversationId) ?? 0, ...incoming.map(m => m.seq)))
    setMessages(all => ({ ...all, [conversationId]: mergeMessages(all[conversationId] ?? [], incoming) }))
    const arrived = new Set(incoming.map(m => m.clientId))
    setOutgoing(list => list.filter(o => !arrived.has(o.clientId)))
  }, [])

  const loadNewest = useCallback(async (id: string) => add(id, await chatApi.messages(id)), [add])

  const put = useCallback((conversation: ChatConversation) => {
    setConversations(list => newestFirst([conversation, ...list.filter(c => c.id !== conversation.id)]))
  }, [])

  const refresh = useCallback(async () => {
    const answer = await chatApi.conversations()
    setMe(answer.me)
    setConversations(answer.conversations)
    setHasMoreConversations(answer.conversations.length === PAGE_SIZE)
    // the others load again when they are opened
    const { activeId: id } = now.current
    setMessages(all => (id && all[id] ? { [id]: all[id] } : {}))
    if (id) await loadNewest(id)
    setStatus('online')
  }, [loadNewest])

  const stopTyping = useCallback((conversationId: string, userId: string) => {
    clearTimeout(typingTimers.current.get(conversationId + userId))
    setTyping(all => ({ ...all, [conversationId]: (all[conversationId] ?? []).filter(id => id !== userId) }))
  }, [])

  const onEvent = useCallback(
    (event: ChatEvent) => {
      if (event.type === 'message' || event.type === 'message-changed') {
        const { message } = event
        const id = message.conversationId
        if (now.current.messages[id]) {
          // a skipped number means an event got lost
          if (message.seq > (highest.current.get(id) ?? 0) + 1) void loadNewest(id).catch(() => {})
          else add(id, [message])
        }
        const isNew = event.type === 'message'
        if (isNew) stopTyping(id, message.senderId)
        if (!now.current.conversations.some(c => c.id === id)) return void chatApi.conversation(id).then(put, () => {})
        setConversations(list => newestFirst(list.map(c => (c.id === id ? withMessage(c, now.current.me, message, isNew) : c))))
      } else if (event.type === 'reaction') {
        const { conversationId, messageId, userId, emoji, on } = event
        setMessages(all => {
          const known = all[conversationId]
          if (!known) return all
          return { ...all, [conversationId]: known.map(m => (m.id === messageId ? withReaction(m, userId, emoji, on) : m)) }
        })
      } else if (event.type === 'read') {
        setConversations(list =>
          list.map(c => (c.id === event.conversationId ? withRead(c, now.current.me, event.userId, event.seq) : c)),
        )
      } else if (event.type === 'typing') {
        const { conversationId, userId } = event
        if (userId === now.current.me) return
        clearTimeout(typingTimers.current.get(conversationId + userId))
        typingTimers.current.set(conversationId + userId, setTimeout(() => stopTyping(conversationId, userId), TYPING_MS))
        setTyping(all => ({ ...all, [conversationId]: [...new Set([...(all[conversationId] ?? []), userId])] }))
      } else if (event.type === 'left') {
        setConversations(list => list.filter(c => c.id !== event.conversationId))
        setActiveId(id => (id === event.conversationId ? null : id))
      } else {
        void chatApi.conversation(event.conversationId).then(put, () => {})
      }
    },
    [add, loadNewest, put, stopTyping],
  )

  useEffect(() => {
    let source: EventSource | undefined
    let retry: ReturnType<typeof setTimeout>
    let stopped = false
    const later = async () => {
      if (stopped) return
      setStatus('connecting')
      // the browser reconnects by itself, except after an answer such as 401 or 502
      if (source?.readyState !== EventSource.CLOSED) return
      const signedOut = await chatApi.conversations().then(
        () => false,
        (err: ChatRequestError) => err.code === 'unauthorized',
      )
      if (stopped) return
      if (signedOut) setStatus('signed-out')
      else retry = setTimeout(connect, 3000 + Math.random() * 3000)
    }
    const connect = () => {
      source = chatApi.events()
      // load after the stream is open, so nothing falls between the two
      source.addEventListener('ready', () => {
        refresh().catch(() => {
          source?.close()
          void later()
        })
      })
      source.onmessage = message => onEvent(JSON.parse(message.data) as ChatEvent)
      source.onerror = () => void later()
    }
    connect()
    const timers = typingTimers.current
    return () => {
      stopped = true
      clearTimeout(retry)
      for (const timer of timers.values()) clearTimeout(timer)
      source?.close()
    }
  }, [onEvent, refresh])

  const active = conversations.find(c => c.id === activeId) ?? null

  // read once it is on a screen someone looks at
  const unread = active?.unread ?? 0
  const lastSeq = active?.lastSeq ?? 0
  useEffect(() => {
    if (!activeId || unread === 0) return
    const read = () => {
      if (document.visibilityState === 'visible') void chatApi.read(activeId, lastSeq).catch(() => {})
    }
    // one request for a burst of messages
    const timer = setTimeout(read, 400)
    document.addEventListener('visibilitychange', read)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [activeId, unread, lastSeq])

  const open = useCallback(
    async (id: string | null) => {
      setActiveId(id)
      if (!id) return
      // found by a search, and older than the ones in the list
      if (!now.current.conversations.some(c => c.id === id)) put(await chatApi.conversation(id))
      if (!now.current.messages[id]) await loadNewest(id)
    },
    [loadNewest, put],
  )

  // a link such as /chat?conversation=<id>, which a notification opens too
  const isOnline = status === 'online'
  useEffect(() => {
    if (!isOnline) return
    const show = (id: unknown) => typeof id === 'string' && id && void open(id).catch(() => setActiveId(null))
    const url = new URL(window.location.href)
    show(url.searchParams.get('conversation'))
    // once, so a reload does not jump back
    url.searchParams.delete('conversation')
    window.history.replaceState(window.history.state, '', url)
    const onMessage = (event: MessageEvent) => {
      const { open } = (event.data ?? {}) as { open?: unknown }
      if (typeof open === 'string') show(new URL(open, location.href).searchParams.get('conversation'))
    }
    navigator.serviceWorker?.addEventListener('message', onMessage)
    return () => navigator.serviceWorker?.removeEventListener('message', onMessage)
  }, [isOnline, open])

  const deliver = useCallback(
    async ({ clientId, conversationId, body, replyTo, files, uploaded = [] }: OutgoingMessage) => {
      setOutgoing(list => [...list.filter(o => o.clientId !== clientId), { clientId, conversationId, body, replyTo, files, uploaded }])
      try {
        for (const file of files?.slice(uploaded.length) ?? []) uploaded.push((await chatApi.upload(conversationId, file)).id)
        add(conversationId, [await chatApi.send(conversationId, body, clientId, replyTo, uploaded)])
      } catch (err) {
        const error = err instanceof ChatRequestError ? err.code : 'server-error'
        setOutgoing(list => list.map(o => (o.clientId === clientId ? { ...o, error } : o)))
      }
    },
    [add],
  )

  return {
    status,
    /** The id of the signed-in user. */
    me,
    conversations,
    active,
    /** Messages of the open conversation, oldest first. */
    messages: (activeId && messages[activeId]) || [],
    outgoing: outgoing.filter(o => o.conversationId === activeId),
    /** User ids that are typing in the open conversation. */
    typing: (activeId && typing[activeId]) || [],
    hasMoreConversations,
    open,

    async loadMoreConversations() {
      const answer = await chatApi.conversations(conversations.at(-1)?.updatedAt)
      setConversations(list => [...list, ...answer.conversations.filter(c => !list.some(known => known.id === c.id))])
      setHasMoreConversations(answer.conversations.length === PAGE_SIZE)
    },

    /** Returns false when there is nothing older. */
    async loadOlder(): Promise<boolean> {
      const first = activeId && messages[activeId]?.[0]
      if (!first) return false
      const older = await chatApi.messages(activeId, first.seq)
      setMessages(all => ({ ...all, [activeId]: [...older, ...(all[activeId] ?? []).filter(m => m.seq >= first.seq)] }))
      return older.length === PAGE_SIZE
    },

    async start(emails: string[], title?: string, announcement?: boolean) {
      const conversation = await chatApi.start(emails, title, announcement)
      put(conversation)
      await open(conversation.id)
    },

    /** `replyTo` is the id of the message it answers. */
    send(body: string, replyTo?: string, files: File[] = []) {
      if (!activeId || (!body.trim() && files.length === 0)) return
      void deliver({ clientId: newClientId(), conversationId: activeId, body: body.trim(), replyTo, files })
    },
    /** Sends a failed message again. It cannot arrive twice. */
    resend: deliver,
    discard: (clientId: string) => setOutgoing(list => list.filter(o => o.clientId !== clientId)),

    async edit(messageId: string, body: string) {
      const message = await chatApi.edit(messageId, body)
      add(message.conversationId, [message])
    },
    async remove(messageId: string) {
      const message = await chatApi.remove(messageId)
      add(message.conversationId, [message])
    },

    /** Adds your reaction, or takes it back. The event that follows updates the screen. */
    react(message: ChatMessage, emoji: string) {
      const isOn = message.reactions.some(r => r.emoji === emoji && r.userIds.includes(me))
      return chatApi.react(message.id, emoji, !isOn)
    },

    /** Call on every key press. It tells the others at most every three seconds. */
    noteTyping() {
      if (!activeId || Date.now() - typedAt.current < 3000) return
      typedAt.current = Date.now()
      void chatApi.typing(activeId).catch(() => {})
    },
  }
}

export type UseChat = ReturnType<typeof useChat>
