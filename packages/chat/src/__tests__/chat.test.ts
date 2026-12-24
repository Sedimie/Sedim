import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ChatDb } from '../types'
import { type Dialect, makeApp, makeDb, soon } from './setup'

describe.each<Dialect>(['sqlite', 'postgres'])('chat on %s', dialect => {
  let db: ChatDb
  let app: ReturnType<typeof makeApp>
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)
  beforeEach(() => void (app = makeApp(db)))

  const texts = (answer: { body: { messages: { body: string }[] } }) => answer.body.messages.map(m => m.body)

  it('sends, lists and delivers messages to everyone in the conversation, and nobody else', async () => {
    const group = await app.start('ann', ['ben'], 'Trip')
    const [ann, ben, cat] = await Promise.all([app.listen('ann'), app.listen('ben'), app.listen('cat')])
    expect((await app.send('ann', group.id, ' hello ')).body.message).toMatchObject({ body: 'hello', seq: 1, senderId: 'ann' })
    await soon()
    for (const stream of [ann, ben]) expect(stream.events).toMatchObject([{ type: 'message', message: { body: 'hello' } }])
    expect(cat.events).toEqual([])
    expect(texts(await app.call('ben', 'GET', `/conversations/${group.id}/messages`))).toEqual(['hello'])
  })

  it('numbers parallel messages without gaps or duplicates', async () => {
    const group = await app.start('ann', ['ben'], 'Busy')
    await Promise.all(Array.from({ length: 40 }, (_, i) => app.send(i % 2 ? 'ann' : 'ben', group.id, `m${i}`)))
    const { body } = await app.call('ann', 'GET', `/conversations/${group.id}/messages`)
    expect(body.messages.map((m: { seq: number }) => m.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1))
  })

  it('stores a message once when the browser sends it again', async () => {
    const group = await app.start('ann', ['ben'], 'Retry')
    const first = await app.send('ann', group.id, 'once', 'same-client-id')
    const again = await app.send('ann', group.id, 'once', 'same-client-id')
    const together = await Promise.all([1, 2, 3].map(() => app.send('ben', group.id, 'x', 'other-client-id')))
    expect(again.body.message.id).toBe(first.body.message.id)
    expect(new Set(together.map(t => t.body.message.id)).size).toBe(1)
    expect(texts(await app.call('ann', 'GET', `/conversations/${group.id}/messages`))).toEqual(['once', 'x'])
  })

  it('keeps outsiders out of every route', async () => {
    const group = await app.start('ann', ['ben'], 'Private')
    const { message } = (await app.send('ann', group.id, 'secret')).body
    const at = `/conversations/${group.id}`
    for (const [method, path, body] of [
      ['GET', at],
      ['GET', `${at}/messages`],
      ['POST', `${at}/messages`, { body: 'x', clientId: 'outsider-1' }],
      ['POST', `${at}/read`, { seq: 1 }],
      ['POST', `${at}/typing`],
      ['POST', `${at}/members`, { email: 'cat@x.io' }],
      ['DELETE', `${at}/members/ben`],
      ['PATCH', `/messages/${message.id}`, { body: 'x' }],
      ['DELETE', `/messages/${message.id}`],
    ] as const) {
      expect([path, (await app.call('cat', method, path, body)).status]).toEqual([path, 404])
      expect([path, (await app.call(null, method, path, body)).status]).toEqual([path, 401])
    }
    expect((await app.call('cat', 'GET', '/conversations')).body.conversations.some((c: { id: string }) => c.id === group.id)).toBe(false)
  })

  it('lets members only change their own messages, and owners delete any', async () => {
    const group = await app.start('ann', ['ben'], 'Edits')
    const own = (await app.send('ann', group.id, 'by ann')).body.message
    const other = (await app.send('ben', group.id, 'by ben')).body.message
    expect((await app.call('ben', 'PATCH', `/messages/${own.id}`, { body: 'x' })).status).toBe(403)
    expect((await app.call('ben', 'DELETE', `/messages/${own.id}`)).status).toBe(403)
    expect((await app.call('ann', 'PATCH', `/messages/${other.id}`, { body: 'x' })).status).toBe(403)
    expect((await app.call('ben', 'PATCH', `/messages/${other.id}`, { body: 'fixed' })).body.message).toMatchObject({ body: 'fixed', seq: 2 })
    expect((await app.call('ann', 'DELETE', `/messages/${other.id}`)).status).toBe(200)
    expect((await db.findMessage(other.id))!.body).toBe('')
    expect((await app.call('ben', 'PATCH', `/messages/${other.id}`, { body: 'back' })).status).toBe(403)
  })

  it('hides older messages from people who join later, also when one is edited', async () => {
    const group = await app.start('ann', ['ben'], 'Late')
    const old = (await app.send('ann', group.id, 'before')).body.message
    await app.call('ann', 'POST', `/conversations/${group.id}/members`, { email: 'CAT@x.io ' })
    const cat = await app.listen('cat')
    await app.call('ann', 'PATCH', `/messages/${old.id}`, { body: 'before, edited' })
    expect((await app.call('cat', 'GET', `/conversations/${group.id}`)).body.conversation.lastMessage).toBe(null)
    await app.send('ann', group.id, 'after')
    await soon()
    expect(cat.events.map(e => e.message?.body)).toEqual(['after'])
    for (const query of ['', '?after=0', '?before=2']) {
      expect(texts(await app.call('cat', 'GET', `/conversations/${group.id}/messages${query}`))).not.toContain('before, edited')
    }
  })

  it('cuts off removed members at once, and never leaves a group without an owner', async () => {
    const group = await app.start('ann', ['ben', 'cat'], 'Leaving')
    const ben = await app.listen('ben')
    expect((await app.call('cat', 'DELETE', `/conversations/${group.id}/members/ben`)).status).toBe(403)
    await app.call('ann', 'DELETE', `/conversations/${group.id}/members/ben`)
    await app.send('ann', group.id, 'without ben')
    await soon()
    expect(ben.events).toEqual([{ type: 'left', conversationId: group.id }])
    expect((await app.send('ben', group.id, 'hi')).status).toBe(404)
    await app.call('ann', 'DELETE', `/conversations/${group.id}/members/ann`)
    expect((await app.call('cat', 'GET', `/conversations/${group.id}`)).body.conversation.members).toMatchObject([{ userId: 'cat', role: 'owner' }])
  })

  it('opens one conversation per pair, also when both start it at once', async () => {
    const [a, b] = await Promise.all([app.start('cat', ['dan']), app.start('dan', ['cat'])])
    expect(a.id).toBe(b.id)
    expect((await app.start('cat', ['dan'])).members).toHaveLength(2)
    expect((await app.call('cat', 'DELETE', `/conversations/${a.id}/members/dan`)).status).toBe(403)
  })

  it('stops messages and invitations between people who blocked each other', async () => {
    const direct = await app.start('ben', ['dan'])
    await app.call('dan', 'POST', '/blocks', { userId: 'ben' })
    for (const user of ['ben', 'dan']) expect((await app.send(user, direct.id, 'hi')).body).toEqual({ error: 'blocked' })
    const invite = await app.call('ben', 'POST', '/conversations', { emails: ['dan@x.io'], title: 'Come' })
    const unknown = await app.call('ben', 'POST', '/conversations', { emails: ['nobody@x.io'], title: 'Come' })
    expect(invite).toEqual(unknown)
    expect((await app.call('dan', 'GET', '/blocks')).body.blocked).toEqual(['ben'])
    await app.call('dan', 'DELETE', '/blocks/ben')
    expect((await app.send('ben', direct.id, 'hi')).status).toBe(200)
  })

  it('counts unread messages and never moves the read mark back or past the end', async () => {
    const group = await app.start('ann', ['ben'], 'Unread')
    for (const body of ['1', '2', '3']) await app.send('ann', group.id, body)
    const unread = async (user: string) => (await app.call(user, 'GET', `/conversations/${group.id}`)).body.conversation.unread
    expect([await unread('ann'), await unread('ben')]).toEqual([0, 3])
    await app.call('ben', 'POST', `/conversations/${group.id}/read`, { seq: 2 })
    await app.call('ben', 'POST', `/conversations/${group.id}/read`, { seq: 1 })
    expect(await unread('ben')).toBe(1)
    await app.call('ben', 'POST', `/conversations/${group.id}/read`, { seq: 999 })
    await app.send('ann', group.id, '4')
    expect(await unread('ben')).toBe(1)
    await db.setRead(group.id, 'ben', 1) // a slower request that arrives last
    expect(await unread('ben')).toBe(1)
  })

  it('shares read marks in small groups only', async () => {
    const group = await app.start('ann', ['ben'], 'Reads')
    await app.send('ann', group.id, 'hi')
    const streams = await Promise.all([app.listen('ann'), app.listen('ben')])
    const readers = async (seq: number) => {
      await app.call('ben', 'POST', `/conversations/${group.id}/read`, { seq })
      await soon()
      return streams.map(s => s.events.splice(0).filter(e => e.type === 'read').length)
    }
    expect(await readers(1)).toEqual([1, 1])
    await db.addMembers(Array.from({ length: 20 }, (_, i) => ({ conversationId: group.id, userId: `extra-${i}`, name: 'x', role: 'member' as const, joinedSeq: 0, lastReadSeq: 0 })))
    await app.send('ann', group.id, 'hi all')
    expect(await readers(2)).toEqual([0, 1])
  })

  it('stores two copies that arrive at different servers once', async () => {
    const group = await app.start('ann', ['ben'], 'Copies')
    const add = (id: string, clientId: string) =>
      db.addMessage({ id: `${dialect}-${id}`, conversationId: group.id, senderId: 'ann', clientId, body: 'x', replyToId: null, createdAt: new Date(), editedAt: null, deletedAt: null })
    const seqs = await Promise.all([add('copy-1', 'same'), add('copy-2', 'same'), add('copy-3', 'other')])
    expect(seqs.filter(seq => seq === null)).toHaveLength(1)
    expect(new Set(seqs).size).toBe(3)
    expect((await db.findMember(group.id, 'ann'))?.lastReadSeq).toBe(Math.max(...seqs.map(Number)))
    await expect(db.addMessage({ id: `${dialect}-gone`, conversationId: 'gone', senderId: 'ann', clientId: 'c', body: 'x', replyToId: null, createdAt: new Date(), editedAt: null, deletedAt: null })).rejects.toThrow()
  })

  it('pages through long conversations in both directions', async () => {
    const group = await app.start('ann', ['ben'], 'Long')
    for (let i = 1; i <= 60; i++) {
      await db.addMessage({ id: `${dialect}-${i}`, conversationId: group.id, senderId: 'ann', clientId: `c${i}`, body: `${i}`, replyToId: null, createdAt: new Date(), editedAt: null, deletedAt: null })
    }
    const page = async (query: string) => texts(await app.call('ann', 'GET', `/conversations/${group.id}/messages${query}`))
    expect([(await page('')).at(0), (await page('')).at(-1)]).toEqual(['11', '60'])
    expect([(await page('?before=11')).length, (await page('?before=11')).at(-1)]).toEqual([10, '10'])
    expect([(await page('?after=5')).at(0), (await page('?after=5')).at(-1)]).toEqual(['6', '55'])
  })

  it('refuses bad input without a server error', async () => {
    const group = await app.start('ann', ['ben'], 'Input')
    const at = `/conversations/${group.id}`
    const status = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => (await app.call('ann', method, path, body, headers)).status
    expect(await status('POST', `${at}/messages`, { body: 'x', clientId: 'form-post-1' }, { 'content-type': 'text/plain' })).toBe(415)
    expect(await status('DELETE', '/blocks/ben', '', { 'content-type': '' })).toBe(200)
    expect(await status('POST', `${at}/messages`, '{"body":')).toBe(400)
    expect(await status('POST', `${at}/messages`, '[]')).toBe(400)
    expect(await status('POST', `${at}/messages`, { body: '  ', clientId: 'client-id-1' })).toBe(400)
    expect(await status('POST', `${at}/messages`, { body: { a: 1 }, clientId: 'client-id-1' })).toBe(400)
    expect(await status('POST', `${at}/messages`, { body: 'x', clientId: { a: 1 } })).toBe(400)
    expect(await status('POST', `${at}/messages`, { body: 'x'.repeat(4001), clientId: 'client-id-1' })).toBe(413)
    expect(await status('POST', `${at}/messages`, { body: 'x'.repeat(70_000), clientId: 'client-id-1' })).toBe(413)
    expect(await status('POST', `${at}/messages`, { body: 'zero \0 byte', clientId: 'client-id-0' })).toBe(200)
    expect(await status('POST', `${at}/read`, { seq: 'NaN' })).toBe(400)
    expect(await status('GET', `${at}/messages?after=-1`)).toBe(400)
    expect(await status('GET', '/conversations?before=x')).toBe(400)
    expect(await status('GET', '/conversations/%')).toBe(400)
    expect(await status('POST', '/conversations', { emails: 'ben@x.io' })).toBe(400)
    expect(await status('POST', '/conversations', { emails: [{ a: 1 }] })).toBe(404)
    expect(await status('PUT', at)).toBe(404)
    expect(await status('GET', "/conversations/'; drop table chat_messages; --")).toBe(404)
  })

  it('limits how fast one person can send', async () => {
    const group = await app.start('ann', ['ben'], 'Flood')
    const answers = await Promise.all(Array.from({ length: 70 }, (_, i) => app.send('ann', group.id, `${i}`)))
    expect(answers.filter(a => a.status === 200)).toHaveLength(60)
    expect(answers.filter(a => a.status === 429)).toHaveLength(10)
    // a retry of a message that arrived is not a new one
    const { clientId, body } = answers.find(a => a.status === 200)!.body.message
    expect((await app.send('ann', group.id, body, clientId)).status).toBe(200)
  })
})
