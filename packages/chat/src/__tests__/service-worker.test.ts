import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const code = readFileSync(path.resolve(import.meta.dirname, '../ui/chat-sw.js'), 'utf8')

async function click(windows: object[]) {
  const handlers: Record<string, (event: object) => void> = {}
  const openWindow = vi.fn()
  const self = { addEventListener: (name: string, run: (event: object) => void) => (handlers[name] = run), clients: { matchAll: async () => windows, openWindow } }
  runInNewContext(code, { self, URL, encodeURIComponent })
  let done: Promise<unknown> | undefined
  handlers['notificationclick']!({ notification: { close() {}, tag: 'c 1' }, waitUntil: (p: Promise<unknown>) => (done = p) })
  await done
  return openWindow
}

it('a click on a notification opens its conversation, in the open tab if there is one', async () => {
  expect(await click([])).toHaveBeenCalledWith('/chat?conversation=c%201')
  const tab = { url: 'https://a.io/chat', focus: vi.fn(), postMessage: vi.fn() }
  expect(await click([tab])).not.toHaveBeenCalled()
  expect(tab.postMessage).toHaveBeenCalledWith({ openConversation: 'c 1' })
  expect(tab.focus).toHaveBeenCalled()
})
