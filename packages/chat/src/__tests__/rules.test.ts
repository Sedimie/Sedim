import { beforeAll, describe, expect, it } from 'vitest'
import { ChatError } from '../service'
import type { ChatDb } from '../types'
import { type Dialect, makeApp, makeDb, soon } from './setup'

describe.each<Dialect>(['sqlite', 'postgres'])('chat rules and answers on %s', dialect => {
  let db: ChatDb
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)

  it('keeps people apart who may not talk, as if they had no account', async () => {
    const app = makeApp(db, { rules: { mayTalk: (me, other) => (me.email < 'c') === (other.email < 'c') } })
    const refused = await app.call('ann', 'POST', '/conversations', { emails: ['cat@x.io'] })
    const unknown = await app.call('ann', 'POST', '/conversations', { emails: ['nobody@x.io'] })
    expect(refused).toEqual(unknown)
    const group = await app.start('ann', ['ben'], 'Team')
    expect((await app.call('ann', 'POST', `/conversations/${group.id}/members`, { email: 'cat@x.io' })).status).toBe(404)
    expect(JSON.stringify(group)).not.toContain('@')
  })

  it('lets a rule change or refuse a message, also when it is edited', async () => {
    const beforeSend = async ({ body }: { body: string }) => {
      if (body.includes('http')) throw new ChatError(403, 'no-links')
      return body.replace('damn', '****')
    }
    const app = makeApp(db, { rules: { beforeSend } })
    const group = await app.start('ann', ['ben'], 'Clean')
    const { message } = (await app.send('ann', group.id, 'damn it')).body
    expect(message.body).toBe('**** it')
    expect(await app.send('ann', group.id, 'http://x')).toEqual({ status: 403, body: { error: 'no-links' } })
    expect((await app.call('ann', 'PATCH', `/messages/${message.id}`, { body: 'http://x' })).status).toBe(403)
  })

  it('can keep owners from deleting messages of others', async () => {
    const app = makeApp(db, { rules: { ownersDelete: false } })
    const group = await app.start('ann', ['ben'], 'Own')
    const { message } = (await app.send('ben', group.id, 'mine')).body
    expect((await app.call('ann', 'DELETE', `/messages/${message.id}`)).status).toBe(403)
    expect((await app.call('ben', 'DELETE', `/messages/${message.id}`)).status).toBe(200)
  })

  it('does not let an edit bring back a message deleted in the meantime', async () => {
    let id = ''
    const app = makeApp(db, { rules: { beforeSend: async ({ body }) => {
      if (id) await app.call('ann', 'DELETE', `/messages/${id}`)
      return body
    } } })
    const chat = await app.start('ann', ['ben'], 'Race')
    id = (await app.send('ann', chat.id, 'secret')).body.message.id
    expect((await app.call('ann', 'PATCH', `/messages/${id}`, { body: 'back' })).status).toBe(403)
    expect((await app.call('ann', 'GET', `/conversations/${chat.id}/messages`)).body.messages[0].body).toBe('')
  })

  it('stores copies that arrive together once, under one number', async () => {
    const app = makeApp(db)
    const chat = await app.start('ann', ['ben'], 'Twice')
    const copy = { body: 'once', clientId: 'same' }
    const answers = await Promise.all([1, 2, 3].map(() => app.call('ann', 'POST', `/conversations/${chat.id}/messages`, copy)))
    expect(new Set(answers.map(a => a.body.message.id)).size).toBe(1)
    expect((await app.call('ben', 'GET', `/conversations/${chat.id}`)).body.conversation).toMatchObject({ unread: 1, lastMessage: { body: 'once' } })
  })

  it('can turn blocking off', async () => {
    const app = makeApp(db, { rules: { blocking: false } })
    expect((await app.call('ann', 'POST', '/blocks', { userId: 'ben' })).status).toBe(404)
    expect((await app.call('ann', 'GET', '/blocks')).status).toBe(404)
  })

  it('shows the names you give', async () => {
    const app = makeApp(db, { rules: { nameOf: async ({ email }) => `Dr. ${email.split('@')[0]}` } })
    const chat = await app.start('ann', ['ben'], 'Names')
    expect(chat.members.map((m: { name: string }) => m.name).sort()).toEqual(['Dr. ann', 'Dr. ben'])
  })

  it('uses your limits', async () => {
    const app = makeApp(db, { rules: { limits: { sendsPerMinute: 2, messageLength: 5 } } })
    const group = await app.start('ann', ['ben'], 'Few')
    expect((await app.send('ann', group.id, 'too long')).status).toBe(413)
    const statuses = [await app.send('ann', group.id, 'a'), await app.send('ann', group.id, 'b'), await app.send('ann', group.id, 'c')]
    expect(statuses.map(s => s.status)).toEqual([200, 200, 429])
  })

  it('lets only the owner write in an announcement group', async () => {
    const app = makeApp(db)
    const { conversation } = (await app.call('ann', 'POST', '/conversations', { emails: ['ben@x.io'], title: 'News', announcement: true })).body
    expect(conversation.announcement).toBe(true)
    expect((await app.send('ben', conversation.id, 'hi')).status).toBe(403)
    expect((await app.send('ann', conversation.id, 'hi')).status).toBe(200)
  })

  it('shows what a message answers, but not to people who may not see it', async () => {
    const app = makeApp(db)
    const group = await app.start('ann', ['ben'], 'Answers')
    const elsewhere = await app.start('ann', ['cat'], 'Elsewhere')
    const secret = (await app.send('ann', group.id, 'secret')).body.message
    const answer = (user: string, conversation: string, replyTo: unknown) =>
      app.call(user, 'POST', `/conversations/${conversation}/messages`, { body: 'yes', clientId: `r-${Math.random().toString(36).slice(2)}`, replyTo })

    await app.call('ann', 'POST', `/conversations/${group.id}/members`, { email: 'cat@x.io' })
    const [ben, cat] = [await app.listen('ben'), await app.listen('cat')]
    expect((await answer('ben', group.id, secret.id)).body.message.replyTo).toEqual({ id: secret.id, senderId: 'ann', body: 'secret' })
    await soon()
    expect(ben.events[0].message.replyTo.body).toBe('secret')
    expect(cat.events[0].message.replyTo).toEqual({ id: secret.id, senderId: null, body: '' })
    expect(JSON.stringify((await app.call('cat', 'GET', `/conversations/${group.id}/messages`)).body)).not.toContain('secret')
    expect(JSON.stringify((await app.call('cat', 'GET', '/conversations')).body)).not.toContain('secret')

    // another conversation, before joining, wrong type and unknown all look the same
    for (const [user, conversation, id] of [['cat', elsewhere.id, secret.id], ['cat', group.id, secret.id], ['ann', group.id, 'nope']] as const) {
      expect(await answer(user, conversation, id)).toEqual({ status: 404, body: { error: 'reply-not-found' } })
    }
    expect((await answer('ann', group.id, 7)).status).toBe(404)

    await app.call('ann', 'DELETE', `/messages/${secret.id}`)
    expect(JSON.stringify((await app.call('ben', 'GET', `/conversations/${group.id}/messages`)).body)).not.toContain('secret')
  })
})
