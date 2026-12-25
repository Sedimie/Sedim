import { beforeAll, describe, expect, it } from 'vitest'
import { PAGE_SIZE } from '../service'
import type { NotificationsDb } from '../types'
import { type Dialect, KINDS, makeApp, makeDb, makeQueue, soon, subscription } from './setup'

describe.each<Dialect>(['sqlite', 'postgres'])('notifications on %s', dialect => {
  let db: NotificationsDb
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)

  it('arrives once per person and key', async () => {
    const { notifications, call, titles, emails } = makeApp(db)
    const message = { to: ['a1', 'a2', 'a1'], title: 'Hi', key: 'k' }
    await Promise.all([notifications.send('comment', message), notifications.send('comment', message)])
    // someone new in a second try, and the others do not get it again
    await notifications.send('comment', { ...message, to: ['a1', 'a2', 'a3'] })
    for (const user of ['a1', 'a2', 'a3']) expect(await titles(user)).toEqual(['Hi'])
    await notifications.send('bill', message) // another kind is another notification
    expect((await call('a1', 'GET', '')).body.unread).toBe(2)
    await soon()
    expect(emails[0]).toMatchObject({ to: 'a1@x.io', subject: 'Hi' })
  })

  it('goes through the inbox page by page, also when many came at once', async () => {
    const createdAt = new Date()
    const total = PAGE_SIZE * 2 + 5
    await db.add(Array.from({ length: total }, (_, i) => ({ id: `p${String(i).padStart(3, '0')}`, userId: 'b1', kind: 'comment', title: 't', body: '', url: null, createdAt, readAt: null })))
    const { call } = makeApp(db)
    const seen: string[] = []
    let next: string | null = ''
    while (next !== null) {
      const { body } = await call('b1', 'GET', next && `?before=${next}`)
      seen.push(...body.notifications.map((n: { id: string }) => n.id))
      expect(body.unread).toBe(total)
      next = body.next
    }
    expect(new Set(seen).size).toBe(total)
    expect(seen).toHaveLength(total)
    expect((await call('b1', 'GET', '?before=nonsense')).status).toBe(400)
  })

  it('marks as read what was seen, and only for its owner', async () => {
    const { notifications, call } = makeApp(db)
    await notifications.send('comment', { to: ['c1', 'c2'], title: 'one' })
    const [one] = (await call('c1', 'GET', '')).body.notifications
    await new Promise(resolve => setTimeout(resolve, 5))
    await notifications.send('comment', { to: 'c1', title: 'two' })
    await call('c2', 'POST', '/read', { ids: [one.id] })
    expect((await call('c1', 'GET', '')).body.unread).toBe(2)
    await call('c1', 'POST', '/read', { until: one.createdAt })
    const { body } = await call('c1', 'GET', '')
    expect(body.notifications.map((n: { title: string; readAt: string | null }) => [n.title, n.readAt !== null])).toEqual([['two', false], ['one', true]])
    for (const bad of [{}, { ids: 'x' }, { ids: [1] }, { until: 'x' }]) expect((await call('c1', 'POST', '/read', bad)).status).toBe(400)
  })

  it('follows the settings of each person', async () => {
    const { notifications, call, titles, emails } = makeApp(db)
    const before = (await call('d1', 'GET', '/settings')).body.settings
    expect(before.map((k: { kind: string }) => k.kind)).toEqual(Object.keys(KINDS))
    expect(before[1]).toEqual({ kind: 'news', label: 'News', required: false, channels: [{ channel: 'email', isOn: false }] })
    const set = (kind: string, channel: string, on: unknown) => call('d1', 'POST', '/settings', { kind, channel, on })
    expect((await set('comment', 'inbox', false)).status).toBe(200)
    expect((await set('news', 'email', true)).status).toBe(200)
    expect((await set('bill', 'inbox', false)).status).toBe(403)
    for (const [kind, channel] of [['nope', 'inbox'], ['constructor', 'inbox'], ['news', 'inbox'], ['comment', 'fax']]) expect((await set(kind!, channel!, true)).status).toBe(404)
    expect((await set('comment', 'inbox', 'yes')).status).toBe(400)
    for (const kind of ['comment', 'news', 'bill'] as const) await notifications.send(kind, { to: ['d1', 'd2'], title: kind })
    await soon()
    expect(await titles('d1')).toEqual(['bill'])
    expect((await titles('d2')).sort()).toEqual(['bill', 'comment'])
    expect(emails.filter(e => e.subject === 'news').map(e => e.to)).toEqual(['d1@x.io'])
    await Promise.all([set('comment', 'inbox', true), set('comment', 'inbox', true)])
    await notifications.send('comment', { to: 'd1', title: 'again' })
    expect(await titles('d1')).toContain('again')
  })

  it('pushes to the devices, and tries only those again that failed', async () => {
    const { waiting, queue } = makeQueue()
    const app = makeApp(db, { queue })
    for (const user of ['e1', 'e2']) expect((await app.call(user, 'POST', '/push', { subscription: subscription(user) })).status).toBe(200)
    await app.notifications.send('chat', { to: ['e1', 'e2', 'e3'], title: 'Ann', body: 'hi', url: '/chat?c=1', tag: 'c1', live: true, key: 'm1' })
    await app.notifications.send('chat', { to: ['e3'], title: 'no device, no work' })
    expect(waiting.size).toBe(1)
    app.down.add('e2')
    const [[key, task]] = [...waiting] as [[string, never]]
    await app.notifications.deliver(task, key)
    await app.notifications.deliver(task, key) // the job ran twice
    expect(app.pushed[0]).toMatchObject({ device: 'e1', tag: 'c1', url: '/chat?c=1', live: true })
    expect(waiting.size).toBe(2)
    const [again, retry] = [...waiting][1]!
    expect(retry).toMatchObject({ to: ['e2'] })
    await expect(app.notifications.deliver(retry, again)).rejects.toThrow('did not take it')
    app.down.clear()
    app.pushed.length = 0
    await app.notifications.deliver(retry, again)
    expect(app.pushed.map(p => p.device)).toEqual(['e2'])
  })

  it('does not send what was turned off while it waited, and queues the same push once', async () => {
    const { waiting, queue } = makeQueue()
    const app = makeApp(db, { queue })
    const send = (to: string[]) => app.notifications.send('comment', { to, title: 'late', key: 'g' })
    await app.call('g1', 'POST', '/push', { subscription: subscription('g1') })
    await send(['g1', 'g2'])
    await app.call('g2', 'POST', '/push', { subscription: subscription('g2') })
    await send(['g2', 'g1'])
    expect([...waiting.values()].map(t => t.channel).sort()).toEqual(['email', 'email', 'push'])
    for (const channel of ['email', 'push']) await app.call('g1', 'POST', '/settings', { kind: 'comment', channel, on: false })
    for (const [key, task] of waiting) await app.notifications.deliver(task, key)
    expect(app.emails.map(e => e.to)).toEqual(['g2@x.io'])
    expect(app.pushed).toEqual([])
  })

  it('forgets people and old notifications', async () => {
    const old = { id: 'old', userId: 'f1', kind: 'comment', title: 'old', body: '', url: null, createdAt: new Date(Date.now() - 91 * 86_400_000), readAt: null }
    await db.add([old])
    const { notifications, titles, call } = makeApp(db)
    await notifications.send('comment', { to: 'f1', title: 'new' })
    await soon()
    expect(await titles('f1')).toEqual(['new'])
    await call('f1', 'POST', '/push', { subscription: subscription('f1') })
    await call('f1', 'POST', '/settings', { kind: 'comment', channel: 'email', on: false })
    await notifications.removeUser('f1')
    expect(await titles('f1')).toEqual([])
    expect(await db.listSettings(['f1'])).toEqual([])
    expect(await db.listPushDevices(['f1'])).toEqual([])
  })
})

describe('emails', () => {
  let db: NotificationsDb
  beforeAll(async () => void (db = await makeDb('sqlite')))

  it('are safe to open, and stop with a second click', async () => {
    const { notifications, call, emails } = makeApp(db)
    await notifications.send('comment', { to: 'a', title: 'Hi\r\nBcc: x@y.z', body: '<img src=x>', url: '/posts/1?a=1&b=2' })
    await soon()
    const { subject, html, text } = emails[0]!
    expect(subject).toBe('Hi Bcc: x@y.z')
    expect(html).not.toContain('<img')
    expect(text).toContain('https://app.example/posts/1?a=1&b=2')
    const link = /\/unsubscribe\?token=\S+/.exec(text)![0]
    // a mail scanner opens every link
    expect((await call(null, 'GET', link)).body).toContain('Stop emails about "Comments &#60;3"')
    const isOn = async () => (await notifications.settings('a'))[0]!.channels.find(c => c.channel === 'email')!.isOn
    expect(await isOn()).toBe(true)
    expect((await call(null, 'POST', link, '', { 'content-type': 'text/plain' })).status).toBe(200)
    expect(await isOn()).toBe(false)
    const [body, signature] = link.split('token=')[1]!.split('.')
    const other = Buffer.from(JSON.stringify(['b', 'comment'])).toString('base64url')
    for (const token of [`${other}.${signature}`, `${body}.`, body, '', 'x.y.z']) expect((await call(null, 'POST', `/unsubscribe?token=${token}`)).status).toBe(400)
  })

  it('have no such link when people must know, and skip accounts that are gone', async () => {
    const { notifications, emails } = makeApp(db)
    await notifications.send('bill', { to: ['a', 'gone'], title: 'Pay' })
    await soon()
    expect(emails).toHaveLength(1)
    expect(emails[0]!.text).not.toContain('unsubscribe')
  })

  it('need a secret, or everybody could make the links', async () => {
    const { notifications, call, emails } = makeApp(db, { secret: '' })
    await notifications.send('comment', { to: 'a', title: 'x' })
    await soon()
    expect(emails).toEqual([])
    expect((await call(null, 'POST', '/unsubscribe?token=x.y')).status).toBe(500)
  })

  it('one that fails does not stop the others', async () => {
    const sent: string[] = []
    const sendEmail = async ({ to }: { to: string }) => {
      if (to.startsWith('bad')) throw new Error('refused')
      sent.push(to)
    }
    await makeApp(db, { sendEmail }).notifications.send('bill', { to: ['bad', 'ok'], title: 'Pay' })
    await soon()
    expect(sent).toEqual(['ok@x.io'])
  })
})

it('refuses what would break or be unsafe', async () => {
  const { notifications, call } = makeApp(await makeDb('sqlite'))
  for (const url of ['javascript:alert(1)', '//evil.example', '/\\evil.example', '/\t/evil.example', 'posts/1', 'data:text/html,x']) await expect(notifications.send('comment', { to: 'a', title: 'x', url }), url).rejects.toThrow('url')
  await notifications.send('comment', { to: 'a', title: 'x', url: 'https://other.example/a' })
  await expect(notifications.send('comment', { to: 'a', title: ' ' })).rejects.toThrow('title')
  await expect(notifications.send('nope' as 'comment', { to: 'a', title: 'x' })).rejects.toThrow('kinds.ts')
  await notifications.send('comment', { to: [], title: 'nobody' })
  expect((await call(null, 'GET', '')).status).toBe(401)
  expect((await call('a', 'POST', '/read', '{}', { 'content-type': 'text/plain' })).status).toBe(415)
  expect((await call('a', 'POST', '/read', '[]')).status).toBe(400)
  expect((await call('a', 'POST', '/read', `{"x":"${'x'.repeat(70_000)}"}`)).status).toBe(413)
  expect((await call('a', 'DELETE', '/read')).status).toBe(404)
})
