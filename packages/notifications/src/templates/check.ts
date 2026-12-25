// src/sedim/notifications/check.ts
// Checks notifications with your database: npx tsx --test {{SRC_DIR}}/sedim/notifications/check.ts
// It sends to made-up people only, and no email or push leaves this computer.
// #if postgres | mysql | mongodb
// It uses DATABASE_URL and updates the tables there, so point that to a test database.
// #endif

import assert from 'node:assert/strict'
// #if drizzle | prisma
import { execSync } from 'node:child_process'
// #endif
// #if sqlite
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
// #endif
import { after, before, test } from 'node:test'
// #if email
import type { Email } from './email'
// #endif
import type { Notifications } from './service'

// #if sqlite
const dir = mkdtempSync(path.join(tmpdir(), 'notifications-check-'))
process.env['DATABASE_URL'] = `file:${path.join(dir, 'test.db')}`
// #endif
const API = '{{API_BASE_PATH}}'
/** New people in each run, because the database can keep those of the last. */
const RUN = Date.now().toString(36)
const [ann, ben] = [`ann-${RUN}`, `ben-${RUN}`]

// #if email
const emails: Email[] = []
// #endif
// #if push
const pushes: { to: string; title: string }[] = []
let isPushDown = false
// #endif
let app: typeof import('./config')
let notifications: Notifications & { send(kind: string, message: object): Promise<void> }
let ask: (user: string | null, method: string, path: string, body?: object) => Promise<{ status: number; body: any }> // eslint-disable-line @typescript-eslint/no-explicit-any
before(async () => {
  // #if drizzle
  execSync('npx drizzle-kit push --force', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // #if prisma
  execSync('npx prisma db push', { stdio: ['ignore', 'ignore', 'pipe'] })
  // #endif
  // loaded now, because it connects to the database
  app = await import('./config')
  const [{ createNotifications }, { createNotificationsHandler }, { notificationsDb: db }] = await Promise.all([import('./service'), import('./handler'), import('../notifications-adapter')])
  const secret = 'only-for-tests'
  // #if push
  const { createPush } = await import('./push')
  // #endif
  notifications = createNotifications({
    db,
    kinds: { news: { label: 'News' }, bill: { label: 'Bills', required: true } } as Record<string, { label: string; required?: boolean }>,
    secret,
    siteUrl: 'http://localhost',
    basePath: API,
    // #if email
    findUserById: async id => ({ email: `${id}@example.com` }),
    sendEmail: async email => void emails.push(email),
    // #endif
    // #if push
    push: createPush({
      db,
      secret,
      siteUrl: 'http://localhost',
      sessionOf: async request => request.headers.get('x-user'),
      isLive: async () => true,
      send: async (device, notice) => {
        if (isPushDown) throw new Error('only a check')
        pushes.push({ to: device.userId, title: notice.title })
      },
    }),
    // #endif
  })
  const handler = createNotificationsHandler({ notifications, basePath: API, getUserId: async request => request.headers.get('x-user') })
  ask = async (user, method, path, body) => {
    const headers = { 'content-type': 'application/json', ...(user && { 'x-user': user }) }
    const response = await handler(new Request(`http://localhost${API}${path}`, { method, headers, ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }) }))
    const text = await response.text()
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
})
after(() => {
  // #if sqlite
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  // #endif
  // the database connection would keep this open
  setTimeout(() => process.exit(), 100).unref()
})
// #if email | push
/** Without jobs, emails and pushes go out right after `send`. */
const soon = () => new Promise(resolve => setTimeout(resolve, 300))
// #endif

test('your own kinds load', async () => assert.ok(Array.isArray(await app.notifications.settings(ann))))

test('the inbox: arrives once, is read, and belongs to one person', async () => {
  const news = { to: [ann, ben, ann], title: 'Héllo 👋', body: 'text', url: '/posts/1', key: `first-${RUN}` }
  await notifications.send('news', news)
  await notifications.send('news', news)
  const { body } = await ask(ann, 'GET', '')
  assert.equal(body.unread, 1)
  assert.equal(body.notifications.length, 1)
  assert.equal(body.notifications[0].title, 'Héllo 👋')
  // someone else cannot mark it as read
  await ask(ben, 'POST', '/read', { ids: [body.notifications[0].id] })
  assert.equal((await ask(ann, 'GET', '')).body.unread, 1)
  assert.equal((await ask(ann, 'POST', '/read', { until: body.notifications[0].createdAt })).status, 200)
  assert.equal((await ask(ann, 'GET', '')).body.unread, 0)
  assert.equal((await ask(null, 'GET', '')).status, 401)
})

test('settings: what is turned off does not arrive, what is required does', async () => {
  assert.equal((await ask(ben, 'POST', '/settings', { kind: 'news', channel: 'inbox', on: false })).status, 200)
  assert.equal((await ask(ben, 'POST', '/settings', { kind: 'bill', channel: 'inbox', on: false })).status, 403)
  await notifications.send('news', { to: ben, title: 'not this' })
  await notifications.send('bill', { to: ben, title: 'but this' })
  const titles = (await ask(ben, 'GET', '')).body.notifications.map((n: { title: string }) => n.title)
  assert.ok(titles.includes('but this') && !titles.includes('not this'))
  assert.equal((await ask(ben, 'POST', '/settings', { kind: 'news', channel: 'inbox', on: true })).status, 200)
})
// #if email

test('email: arrives, and its link stops it', async () => {
  const cat = `cat-${RUN}`
  await notifications.send('news', { to: cat, title: 'By <b>email</b>', url: '/posts/1' })
  await soon()
  const [email] = emails.filter(e => e.to === `${cat}@example.com`)
  assert.ok(email && !email.html.includes('<b>'))
  const link = /unsubscribe\?token=\S+/.exec(email.text)![0]
  assert.equal((await ask(null, 'GET', `/${link}`)).status, 200)
  await notifications.send('news', { to: cat, title: 'opening the link alone stops nothing' })
  assert.equal((await ask(null, 'POST', `/${link}`)).status, 200)
  await notifications.send('news', { to: cat, title: 'too late' })
  await soon()
  assert.equal(emails.filter(e => e.to === `${cat}@example.com`).length, 2)
  assert.equal((await ask(null, 'POST', `/${link}x`)).status, 400)
})
// #endif
// #if push

test('push: goes to devices that turned it on, until they turn it off', async () => {
  const dan = `dan-${RUN}`
  const { publicKey } = (await ask(dan, 'GET', '/push')).body
  const subscription = { endpoint: `https://fcm.googleapis.com/fcm/send/${dan}`, keys: { p256dh: publicKey, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } }
  assert.equal((await ask(dan, 'POST', '/push', { subscription })).status, 200)
  await notifications.send('news', { to: dan, title: 'ring' })
  await soon()
  assert.deepEqual(pushes, [{ to: dan, title: 'ring' }])
  isPushDown = true
  // with the module jobs this is what makes it try again
  await assert.rejects(notifications.deliver({ channel: 'push', kind: 'news', to: [dan], notice: { title: 'x', body: '', url: '/', tag: 'x' } }, 'x'))
  assert.equal((await ask(dan, 'POST', '/push', { subscription, on: false })).status, 200)
  isPushDown = false
  await notifications.send('news', { to: dan, title: 'silence' })
  await soon()
  assert.equal(pushes.length, 1)
})
// #endif

test('a deleted account leaves nothing', async () => {
  await notifications.send('news', { to: ann, title: 'gone soon' })
  await notifications.removeUser(ann)
  assert.deepEqual((await ask(ann, 'GET', '')).body, { notifications: [], unread: 0, next: null })
})
// #if testing

test('the routes are in your app, and ask for a login', async () => {
  const { startApp } = await import('../testing')
  const running = await startApp()
  try {
    assert.equal((await running.visitor().get(API)).status, 401)
    assert.equal((await running.visitor().get(`${API}/settings`)).status, 401)
  } finally {
    running.stop()
  }
})
// #endif
