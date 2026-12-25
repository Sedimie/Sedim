// src/sedim/notifications/ui/Notifications.tsx
// A bell for your header, the inbox and the settings. They have class names but no styles of their own:
// import notifications.css, or write yours.

'use client'

import { useEffect, useRef, useState } from 'react'
import { type Channel, type KindSettings, notificationsApi } from './notifications-client'
// #if push
import { type PushState, pushState, setPush } from './notifications-client'
// #endif
import { useNotifications } from './use-notifications'

const FAILED = 'That did not work. Check your connection and try again.'
const CHANNEL_NAMES: Record<Channel, string> = { inbox: 'In the app', email: 'Email', push: 'Push' }
const timeOf = (date: string) => new Date(date).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

/** A button with the number of unread ones, which opens the inbox. */
export function NotificationBell({ allUrl }: { /** Your page with <Notifications />. */ allUrl: string }) {
  const { unread, status } = useNotifications()
  const [isOpen, setIsOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!isOpen) return
    // on the document, because marking as read removes the button that has the focus
    const onPointer = (event: Event) => void (root.current?.contains(event.target as Node) || setIsOpen(false))
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setIsOpen(false)
      button.current?.focus()
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [isOpen])
  if (status === 'signed-out') return null

  return (
    <div
      ref={root}
      className="notifications-bell"
      onBlur={event => {
        // the Tab key went on to the rest of the page
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setIsOpen(false)
      }}
    >
      <button
        ref={button}
        type="button"
        aria-expanded={isOpen}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        onClick={() => setIsOpen(!isOpen)}
      >
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0" />
        </svg>
        {unread > 0 && <span aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {isOpen && (
        <div className="notifications-panel">
          <NotificationList />
          <a href={allUrl}>All notifications and settings</a>
        </div>
      )}
    </div>
  )
}

export function NotificationList() {
  const inbox = useNotifications()
  const [error, setError] = useState('')
  const attempt = (work: Promise<unknown>) => {
    setError('')
    work.catch(() => setError(FAILED))
  }

  if (inbox.status === 'loading') return <p className="notifications-note">Loading...</p>
  if (inbox.status === 'signed-out') return <p className="notifications-note">Your session ended. Sign in again to see your notifications.</p>
  if (inbox.status === 'failed') {
    return (
      <p className="notifications-note">
        Your notifications could not be loaded.{' '}
        <button type="button" onClick={() => void inbox.refresh()}>
          Try again
        </button>
      </p>
    )
  }
  return (
    <section className="notifications-list" aria-label="Notifications">
      <header>
        <h2>Notifications</h2>
        {inbox.unread > 0 && (
          <button type="button" onClick={() => attempt(inbox.markAllRead())}>
            Mark all as read
          </button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {inbox.notifications.length === 0 && <p className="notifications-note">Nothing here yet.</p>}
      <ul>
        {inbox.notifications.map(n => {
          const content = (
            <>
              <strong>{n.title}</strong>
              {n.body && <span>{n.body}</span>}
              <time dateTime={n.createdAt}>{timeOf(n.createdAt)}</time>
            </>
          )
          const read = () => void (n.readAt === null && attempt(inbox.markRead(n.id)))
          return (
            <li key={n.id} data-unread={n.readAt === null ? '' : undefined}>
              {n.url ? (
                <a href={n.url} onClick={read}>
                  {content}
                </a>
              ) : (
                <div>{content}</div>
              )}
              {n.readAt === null && (
                <button type="button" aria-label={`Mark "${n.title}" as read`} onClick={read}>
                  Mark read
                </button>
              )}
            </li>
          )
        })}
      </ul>
      {inbox.hasMore && (
        <button type="button" onClick={() => attempt(inbox.loadMore())}>
          Show older ones
        </button>
      )}
    </section>
  )
}

/** What someone wants to hear about, and where. */
export function NotificationSettings() {
  const [kinds, setKinds] = useState<KindSettings[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    notificationsApi.settings().then(setKinds, () => setError('Your settings could not be loaded. Reload the page to try again.'))
  }, [])

  const show = (kind: string, channel: Channel, isOn: boolean) =>
    setKinds(all => all.map(k => (k.kind === kind ? { ...k, channels: k.channels.map(c => (c.channel === channel ? { channel, isOn } : c)) } : k)))
  async function set(kind: string, channel: Channel, isOn: boolean) {
    setError('')
    show(kind, channel, isOn)
    await notificationsApi.set(kind, channel, isOn).catch(() => {
      show(kind, channel, !isOn)
      setError(FAILED)
    })
  }

  return (
    <section className="notifications-settings" aria-label="Notification settings">
      <h2>What you hear about</h2>
      {error && <p role="alert">{error}</p>}
      {
        // #if push
        <PushSwitch />
        // #endif
      }
      {kinds.map(({ kind, label, required, channels }) => (
        <fieldset key={kind} disabled={required}>
          <legend>{label}</legend>
          {channels.map(({ channel, isOn }) => (
            <label key={channel}>
              <input type="checkbox" checked={isOn} onChange={event => void set(kind, channel, event.target.checked)} />
              {CHANNEL_NAMES[channel]}
            </label>
          ))}
          {required && <small>Always on, because you need to know this.</small>}
        </fieldset>
      ))}
    </section>
  )
}

// #if push
/** Push has to be turned on once in each browser. Shows nothing where there is none. */
export function PushSwitch() {
  const [state, setState] = useState<PushState>('unsupported')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    pushState().then(setState, () => {})
  }, [])
  if (state === 'unsupported') return null

  async function toggle() {
    setBusy(true)
    setError('')
    await setPush(state !== 'on').then(setState, () => setError(FAILED))
    setBusy(false)
  }
  return (
    <p>
      <button type="button" disabled={busy || state === 'blocked'} onClick={() => void toggle()}>
        {state === 'on' ? 'Turn off push on this device' : 'Turn on push on this device'}
      </button>
      {state === 'blocked' && <small>Notifications are blocked in the settings of your browser.</small>}
      {error && <small role="alert">{error}</small>}
    </p>
  )
}

// #endif
/** The whole page: the inbox and the settings. */
export function Notifications() {
  return (
    <div className="notifications">
      <NotificationList />
      <NotificationSettings />
    </div>
  )
}
