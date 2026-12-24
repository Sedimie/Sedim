import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { MemoryBus, RedisBus, type RedisLike } from '../bus'
import { handleNodeRequest } from '../node'
import type { ChatDb } from '../types'
import { makeApp, makeDb, soon } from './setup'

let db: ChatDb
beforeAll(async () => void (db = await makeDb('sqlite')))

describe('event streams', () => {
  it('ends open streams when the user signs out', async () => {
    const app = makeApp(db, { heartbeatMs: 10 })
    const ann = await app.listen('ann')
    await soon()
    expect(ann.isEnded()).toBe(false)
    app.signedOut.add('ann')
    await soon()
    expect(ann.isEnded()).toBe(true)
  })

  it('delivers nothing after signing out, once the last check is old', async () => {
    const bus = new MemoryBus()
    const app = makeApp(db, { bus })
    const [ann, ben] = [await app.listen('ann'), await app.listen('ben')]
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2500)
    app.signedOut.add('ann')
    for (const seq of [1, 2, 3]) await bus.publish(['ann', 'ben'], { type: 'read', conversationId: 'c', userId: 'x', seq })
    await soon()
    later.mockRestore()
    expect([ann.events, ann.isEnded()]).toEqual([[], true])
    expect(ben.events.map(e => e.seq)).toEqual([1, 2, 3])
  })

  it('allows 20 streams per person and frees them when tabs close', async () => {
    const app = makeApp(db)
    const tabs = await Promise.all(Array.from({ length: 21 }, () => app.listen('ann')))
    expect(tabs.map(t => t.status).filter(s => s === 429)).toHaveLength(1)
    for (const tab of tabs) tab.stop()
    await soon()
    expect((await app.listen('ann')).status).toBe(200)
  })

  it('drops a browser that stops reading instead of filling the memory', async () => {
    const bus = new MemoryBus()
    const app = makeApp(db, { bus })
    const response = await app.handler(new Request('http://localhost/chat/events', { headers: { 'x-user': 'ann' } }))
    const event = { type: 'typing', conversationId: 'x'.repeat(10_000), userId: 'ben' } as const
    for (let i = 0; i < 100; i++) await bus.publish(['ann'], event)
    let bytes = 0
    for await (const part of response.body!) bytes += part.length
    expect(bytes).toBeLessThan(300_000)
  })
})

describe('RedisBus', () => {
  // two connections to one fake Redis
  const makeRedis = () => {
    const wire = new EventEmitter()
    return (): RedisLike & { channels: Set<string> } => {
      const channels = new Set<string>()
      return {
        channels,
        publish: async (channel, message) => wire.emit('message', channel, message),
        subscribe: async channel => channels.add(channel),
        on: (_, listener) => wire.on('message', (channel, message) => channels.has(channel) && listener(channel, message)),
      }
    }
  }

  it('delivers between servers', async () => {
    const connect = makeRedis()
    const one = makeApp(db, { bus: new RedisBus(connect(), connect()) })
    const two = makeApp(db, { bus: new RedisBus(connect(), connect()) })
    const group = await one.start('ann', ['ben'], 'Servers')
    const ben = await two.listen('ben')
    await one.send('ann', group.id, 'across')
    await soon()
    expect(ben.events).toMatchObject([{ type: 'message', message: { body: 'across' } }])
  })

  it('sends one Redis message for a whole group, and tries again after a failed start', async () => {
    const connect = makeRedis()
    const subscriber = connect()
    const publisher = connect()
    let sent = 0
    let down = true
    const bus = new RedisBus(
      { ...publisher, publish: (...args) => (sent++, publisher.publish(...args)) },
      { ...subscriber, subscribe: async channel => (down ? Promise.reject(new Error('down')) : subscriber.subscribe(channel)) },
    )
    await expect(bus.subscribe('ann', () => {})).rejects.toThrow('down')
    down = false
    const got: string[] = []
    const stops = await Promise.all(['ann', 'ben', 'cat'].map(id => bus.subscribe(id, () => got.push(id))))
    await bus.publish(['ann', 'ben', 'dan'], { type: 'conversation', conversationId: 'c' })
    expect([sent, got]).toEqual([1, ['ann', 'ben']])
    stops[0]!()
    await bus.publish(['ann', 'ben'], { type: 'conversation', conversationId: 'c' })
    expect(got).toEqual(['ann', 'ben', 'ben'])
  })

  it('still sends while Redis is down', async () => {
    const connect = makeRedis()
    const broken = { ...connect(), publish: async () => Promise.reject(new Error('down')) }
    const app = makeApp(db, { bus: new RedisBus(broken, connect()) })
    const group = await app.start('ann', ['ben'], 'Down')
    const ben = await app.listen('ben')
    expect((await app.send('ann', group.id, 'stored')).status).toBe(200)
    await soon()
    expect(ben.events).toHaveLength(1)
  })
})

describe('on a Node server', () => {
  it('passes requests, streams and closed tabs through', async () => {
    const app = makeApp(db)
    const server = createServer((req, res) => void handleNodeRequest(app.handler, req, res)).listen(0)
    const base = `http://localhost:${(server.address() as AddressInfo).port}/chat`
    const headers = { 'x-user': 'ann', 'content-type': 'application/json' }
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) }).then(r => r.json())
    const { conversation } = await post('/conversations', { emails: ['ben@x.io'], title: 'Node' })
    const abort = new AbortController()
    const reader = (await fetch(`${base}/events`, { headers, signal: abort.signal })).body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready')
    await post(`/conversations/${conversation.id}/messages`, { body: 'hi', clientId: 'node-client-1' })
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"body":"hi"')
    abort.abort()
    await soon()
    // the closed tab gave its place back, so all 20 are free
    const tabs = await Promise.all(Array.from({ length: 20 }, () => fetch(`${base}/events`, { headers })))
    expect(tabs.map(t => t.status)).toEqual(Array(20).fill(200))
    server.closeAllConnections()
    server.close()
  })
})
