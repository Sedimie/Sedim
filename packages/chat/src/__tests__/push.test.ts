import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import webpush from 'web-push'
import { createPush, type PushNotice, vapidKeys } from '../push'
import type { ChatDb } from '../types'
import { type Dialect, makeApp, makeDb, soon } from './setup'

const receiver = vapidKeys('a browser').publicKey
const subscription = (name: string, host = 'fcm.googleapis.com') => ({
  endpoint: `https://${host}/send/${name}`,
  keys: { p256dh: receiver, auth: randomBytes(16).toString('base64url') },
})

describe.each<Dialect>(['sqlite', 'postgres'])('push on %s', dialect => {
  let db: ChatDb
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)

  function make() {
    const sent: (PushNotice & { to: string })[] = []
    const ended = new Set<string>()
    const failing = new Map<string, number>()
    const push = createPush({
      db,
      secret: 's',
      siteUrl: 'https://chat.example',
      sessionOf: async request => `session-${request.headers.get('x-user')}`,
      isLive: async sessionId => !ended.has(sessionId),
      send: async (device, notice) => {
        const statusCode = failing.get(device.endpoint)
        if (statusCode) throw Object.assign(new Error('refused'), { statusCode })
        sent.push({ to: device.userId, ...notice })
      },
    })
    return { ...makeApp(db, { push }), sent, ended, failing }
  }
  type App = ReturnType<typeof make>
  const turnOn = (app: App, user: string, s = subscription(user)) => app.call(user, 'POST', '/push', { subscription: s })

  it('tells the others, not the sender, until they turn it off', async () => {
    const app = make()
    const group = await app.start('ann', ['ben', 'cat'], 'Plans')
    for (const user of ['ann', 'ben']) expect((await turnOn(app, user)).status).toBe(200)
    await turnOn(app, 'ben') // the same device again
    await app.send('ann', group.id, 'x'.repeat(500))
    await soon()
    expect(app.sent).toMatchObject([{ to: 'ben', title: 'Plans', tag: group.id, url: `/chat?conversation=${group.id}` }])
    expect(app.sent[0]!.body).toHaveLength(200)
    expect((await app.call('ben', 'POST', '/push', { subscription: subscription('ben'), on: false })).status).toBe(200)
    await app.send('ann', group.id, 'again')
    await soon()
    expect(app.sent).toHaveLength(1)
  })

  it('stops when the session ends, the browser gave up or the account is gone', async () => {
    const app = make()
    const group = await app.start('ann', ['ben', 'cat', 'dan'], 'Ends')
    for (const user of ['ben', 'cat', 'dan']) await turnOn(app, user)
    app.ended.add('session-ben')
    app.failing.set(subscription('cat').endpoint, 410)
    await app.chat.removeUser('dan')
    await app.send('ann', group.id, 'secret')
    await soon()
    expect(app.sent).toEqual([])
    expect(await db.listPushDevices(['ben', 'cat', 'dan'])).toEqual([])
  })

  it('never sends to an address that is not a push service', async () => {
    const app = make()
    const bad = ['localhost', '169.254.169.254', 'evil.example', 'fcm.googleapis.com.evil.example', 'fcm.googleapis.com:8080', 'x@evil.example', 'evilpush.apple.com']
    for (const host of bad) expect((await turnOn(app, 'ann', subscription('x', host))).body.error, host).toBe('bad-subscription')
    const plain = { ...subscription('x'), endpoint: 'http://fcm.googleapis.com/x' }
    for (const s of [plain, null, 'x', {}, { ...subscription('x'), keys: { p256dh: 'x', auth: 'y' } }]) expect((await turnOn(app, 'ann', s as never)).status).toBe(400)
    for (const host of ['web.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-by3p.notify.windows.com']) expect((await turnOn(app, 'ann', subscription('x', host))).status, host).toBe(200)
  })
})

it('makes keys that push services accept', () => {
  const s = subscription('x')
  const details = webpush.generateRequestDetails(s, 'hi', { vapidDetails: { subject: 'https://chat.example', ...vapidKeys('secret') } })
  expect(details.headers['Authorization']).toContain(`k=${vapidKeys('secret').publicKey}`)
})
