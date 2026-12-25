import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const code = readFileSync(path.resolve(import.meta.dirname, '../ui/push-sw.js'), 'utf8')

async function run(event: 'push' | 'notificationclick', data: object, windows: object[]) {
  const handlers: Record<string, (event: object) => void> = {}
  const openWindow = vi.fn()
  const showNotification = vi.fn()
  const close = vi.fn()
  const self = {
    addEventListener: (name: string, handler: (event: object) => void) => (handlers[name] = handler),
    location: { origin: 'https://a.io' },
    clients: { matchAll: async () => windows, openWindow },
    registration: { showNotification, getNotifications: async () => [{ close }] },
  }
  runInNewContext(code, { self, URL })
  let done: Promise<unknown> | undefined
  handlers[event]!({ data: { json: () => data }, notification: { close() {}, data }, waitUntil: (p: Promise<unknown>) => (done = p) })
  await done
  return { openWindow, showNotification, close }
}
const tab = (url: string, focused = false) => ({ url, focused, focus: vi.fn(), postMessage: vi.fn() })

it('a click opens the page, in the open tab if there is one', async () => {
  const chat = { url: '/chat?conversation=c1', live: true }
  expect((await run('notificationclick', chat, [tab('https://a.io/')])).openWindow).toHaveBeenCalledWith('https://a.io/chat?conversation=c1')
  const open = tab('https://a.io/chat')
  expect((await run('notificationclick', chat, [open])).openWindow).not.toHaveBeenCalled()
  expect(open.postMessage).toHaveBeenCalledWith({ open: chat.url })
  expect(open.focus).toHaveBeenCalled()
  // a page that does not show it by itself needs its own tab
  const post = { url: '/posts?id=2' }
  expect((await run('notificationclick', post, [tab('https://a.io/posts?id=1')])).openWindow).toHaveBeenCalledWith('https://a.io/posts?id=2')
})

it('stays silent only for someone who looks at the chat', async () => {
  const notice = { title: 'Ann', body: 'hi', url: '/chat?conversation=c1', tag: 'c1', live: true }
  const away = await run('push', notice, [tab('https://a.io/chat')])
  expect(away.showNotification).toHaveBeenCalledWith('Ann', { body: 'hi', tag: 'c1', data: { url: notice.url, live: true }, silent: false })
  expect(away.close).not.toHaveBeenCalled()
  const reading = await run('push', notice, [tab('https://a.io/chat', true)])
  expect(reading.showNotification.mock.calls[0]![1]).toMatchObject({ silent: true })
  expect(reading.close).toHaveBeenCalled()
  const old = await run('push', { title: 'Ann', body: 'hi', conversationId: 'c1' }, [])
  expect(old.showNotification).toHaveBeenCalledWith('Ann', { body: 'hi', tag: 'c1', data: { url: notice.url, live: true }, silent: false })
  const other = await run('push', { ...notice, live: undefined }, [tab('https://a.io/chat', true)])
  expect(other.close).not.toHaveBeenCalled()
})
