// push-sw.js: shows notifications while your app is closed. It has to be served at /push-sw.js.

const tabs = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true })
const isAt = (tab, url) => new URL(tab.url).pathname === new URL(url, self.location.origin).pathname

// takes the place of an older worker at once
self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('push', event => event.waitUntil(show(event.data.json())))

async function show({ title, body, conversationId, url, tag, live = false }) {
  // a chat that was not upgraded yet sends only its id
  if (conversationId) [url, tag, live] = [`/chat?conversation=${encodeURIComponent(conversationId)}`, conversationId, true]
  const open = await tabs()
  // a list of notifications loads again
  for (const tab of open) tab.postMessage({ arrived: true })
  const isSeen = live && open.some(tab => tab.focused && isAt(tab, url))
  // Safari takes the permission back when a push shows nothing, so it is shown and closed again
  await self.registration.showNotification(title, { body, tag, data: { url, live }, silent: isSeen })
  if (isSeen) for (const shown of await self.registration.getNotifications({ tag })) shown.close()
}

self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil(go(event.notification.data))
})

async function go({ url, live }) {
  const target = new URL(url, self.location.origin).href
  const tab = (await tabs()).find(tab => (live ? isAt(tab, url) : tab.url === target))
  if (!tab) return self.clients.openWindow(target)
  if (live) tab.postMessage({ open: url })
  return tab.focus()
}
