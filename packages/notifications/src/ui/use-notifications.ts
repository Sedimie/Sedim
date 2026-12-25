// src/sedim/notifications/ui/use-notifications.ts
// The inbox of the signed-in user. Build your own screen on it, or use the components in Notifications.tsx.

'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { type Notification, NotificationsRequestError, notificationsApi } from './notifications-client'

/** How often a visible page looks for new ones. With push turned on, they also show up at once. */
const LOOK_EVERY_MS = 60_000
/** Tells the other parts of the page, such as the bell, that something was read. */
const CHANGED = 'sedim-notifications-changed'

export type InboxStatus = 'loading' | 'ready' | 'failed' | 'signed-out'

export function useNotifications() {
  const [status, setStatus] = useState<InboxStatus>('loading')
  const [notifications, setNotifications] = useState<Notification[]>([])
  const [unread, setUnread] = useState(0)
  const [next, setNext] = useState<string | null>(null)
  const asked = useRef(0)
  const shown = useRef(0)
  useEffect(() => void (shown.current = notifications.length), [notifications])

  /** Loads everything again that is shown. */
  const refresh = useCallback(async () => {
    const turn = ++asked.current
    try {
      const page = await notificationsApi.list()
      const all = page.notifications
      let { next } = page
      while (next && all.length < shown.current) {
        const more = await notificationsApi.list(next)
        all.push(...more.notifications)
        next = more.next
      }
      // an answer that was overtaken by a later one
      if (turn !== asked.current) return
      setNotifications(all)
      setUnread(page.unread)
      setNext(next)
      setStatus('ready')
    } catch (err) {
      if (turn !== asked.current) return
      const isSignedOut = err instanceof NotificationsRequestError && err.code === 'unauthorized'
      setStatus(was => (isSignedOut ? 'signed-out' : was === 'ready' ? was : 'failed'))
    }
  }, [])

  useEffect(() => {
    const look = () => void (document.visibilityState === 'visible' && refresh())
    const onMessage = (event: MessageEvent) => void ((event.data as { arrived?: unknown } | null)?.arrived && refresh())
    look()
    const timer = setInterval(look, LOOK_EVERY_MS)
    document.addEventListener('visibilitychange', look)
    window.addEventListener(CHANGED, look)
    navigator.serviceWorker?.addEventListener('message', onMessage)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', look)
      window.removeEventListener(CHANGED, look)
      navigator.serviceWorker?.removeEventListener('message', onMessage)
    }
  }, [refresh])

  const loadMore = useCallback(async () => {
    if (!next) return
    const page = await notificationsApi.list(next)
    setNotifications(known => [...known, ...page.notifications.filter(n => !known.some(k => k.id === n.id))])
    setNext(page.next)
  }, [next])

  const markRead = useCallback(async (id: string) => {
    await notificationsApi.read(id)
    window.dispatchEvent(new Event(CHANGED))
  }, [])

  const markAllRead = useCallback(async () => {
    const newest = notifications[0]
    if (!newest) return
    await notificationsApi.readUntil(newest.createdAt)
    window.dispatchEvent(new Event(CHANGED))
  }, [notifications])

  return { status, notifications, unread, hasMore: next !== null, refresh, loadMore, markRead, markAllRead }
}
