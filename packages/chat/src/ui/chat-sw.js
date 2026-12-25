// chat-sw.js: shows chat notifications while the page is closed. It has to be served at /chat-sw.js.

const CHAT_PAGE = '/chat'

self.addEventListener('push', event => event.waitUntil(show(event.data.json())))

async function show({ title, body, conversationId }) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const isReading = windows.some(w => w.focused && new URL(w.url).pathname === CHAT_PAGE)
  // Safari takes the permission back when a push shows nothing, so it is shown and closed again
  await self.registration.showNotification(title, { body, tag: conversationId, silent: isReading })
  if (isReading) for (const shown of await self.registration.getNotifications({ tag: conversationId })) shown.close()
}

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const conversation = event.notification.tag
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
      const open = windows.find(w => new URL(w.url).pathname === CHAT_PAGE)
      if (!open) return self.clients.openWindow(`${CHAT_PAGE}?conversation=${encodeURIComponent(conversation)}`)
      open.postMessage({ openConversation: conversation })
      return open.focus()
    }),
  )
})
