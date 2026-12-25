import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { DiskFiles, type FileStore } from '../files'
import type { ChatRules } from '../service'
import type { ChatDb } from '../types'
import { type Dialect, makeApp, makeDb, memoryFiles, soon } from './setup'

describe.each<Dialect>(['sqlite', 'postgres'])('files, reactions and search on %s', dialect => {
  let db: ChatDb
  beforeAll(async () => void (db = await makeDb(dialect)), 60_000)

  function make(rules: ChatRules = {}, files = memoryFiles(), sharedFiles?: FileStore) {
    const app = makeApp(db, { files: files.store, rules, ...(sharedFiles && { sharedFiles }) })
    const upload = async (user: string, conversation: string, content: string | Uint8Array, headers: Record<string, string> = {}) => {
      const response = await app.handler(
        new Request(`http://localhost/chat/conversations/${conversation}/files`, {
          method: 'POST',
          headers: { 'x-user': user, 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent('käse.png'), 'x-file-type': 'image/png', ...headers },
          body: content as BodyInit,
        }),
      )
      // biome-ignore lint/suspicious/noExplicitAny: test answers are read freely
      return { status: response.status, body: (await response.json()) as any }
    }
    const download = (user: string, id: string) => app.handler(new Request(`http://localhost/chat/files/${id}`, { headers: { 'x-user': user } }))
    let n = 0
    const post = (user: string, conversation: string, body: object) => app.call(user, 'POST', `/conversations/${conversation}/messages`, { clientId: `x${++n}`, ...body })
    return { ...app, ...files, upload, download, post }
  }
  const at = (id: string) => `/conversations/${id}`

  it('puts new files into the shared store, and still finds the old ones', async () => {
    const old = memoryFiles()
    const before = make({}, old)
    const group = await before.start('ann', ['ben'], 'Moving')
    const { file } = (await before.upload('ann', group.id, 'old')).body
    const shared = memoryFiles()
    const now = make({}, old, shared.store)
    const { file: newer } = (await now.upload('ann', group.id, 'new')).body
    expect([[...old.kept.keys()], [...shared.kept.keys()]]).toEqual([[file.id], [newer.id]])
    const sent = await now.post('ann', group.id, { files: [file.id, newer.id] })
    expect(await (await now.download('ben', file.id)).text()).toBe('old')
    expect(await (await now.download('ben', newer.id)).text()).toBe('new')
    await now.call('ann', 'DELETE', `/messages/${sent.body.message.id}`)
    expect([old.kept.size, shared.kept.size]).toEqual([0, 0])
  })

  it('sends a file, and only people of the conversation can read it', async () => {
    const app = make()
    const group = await app.start('ann', ['ben'], 'Files')
    const { file } = (await app.upload('ann', group.id, 'bytes')).body
    expect(file).toMatchObject({ name: 'käse.png', type: 'image/png', size: 5 })
    expect((await app.download('ben', file.id)).status).toBe(404) // not sent yet
    const ben = await app.listen('ben')
    const sent = await app.post('ann', group.id, { files: [file.id] })
    expect(sent.body.message).toMatchObject({ body: '', files: [file] })
    await soon()
    expect(ben.events[0].message.files).toEqual([file])
    const got = await app.download('ben', file.id)
    expect(await got.text()).toBe('bytes')
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await app.download('cat', file.id)).status).toBe(404)
    expect((await app.call('ben', 'GET', `${at(group.id)}/messages`)).body.messages[0].files).toEqual([file])

    // someone who joins later sees neither the message nor its file
    await app.call('ann', 'POST', `${at(group.id)}/members`, { email: 'cat@x.io' })
    expect((await app.download('cat', file.id)).status).toBe(404)

    await app.call('ann', 'DELETE', `/messages/${sent.body.message.id}`)
    expect((await app.download('ben', file.id)).status).toBe(404)
    expect(app.kept.size).toBe(0)
    expect(await db.findFile(file.id)).toBeNull()
  })

  it('takes no file of someone else, of another conversation, or that was sent already', async () => {
    const app = make()
    const [one, two] = [await app.start('ann', ['ben'], 'One'), await app.start('ann', ['ben'], 'Two')]
    const { file } = (await app.upload('ann', one.id, 'x')).body
    const refused = { status: 404, body: { error: 'file-not-found' } }
    expect(await app.post('ben', one.id, { files: [file.id] })).toEqual(refused)
    expect(await app.post('ann', two.id, { files: [file.id] })).toEqual(refused)
    expect((await app.post('ann', one.id, { body: 'look', files: [file.id] })).status).toBe(200)
    expect(await app.post('ann', one.id, { files: [file.id] })).toEqual(refused)
    expect((await app.post('ann', one.id, { files: [] })).body.error).toBe('body-required')
  })

  it('refuses uploads that are too large, forged, from outsiders, or where one may not write', async () => {
    const app = make({ limits: { fileBytes: 10 } })
    const group = await app.start('ann', ['ben'], 'Limits')
    expect((await app.upload('ann', group.id, 'x'.repeat(11))).status).toBe(413)
    expect((await app.upload('ann', group.id, '')).body.error).toBe('file-empty')
    expect((await app.upload('cat', group.id, 'x')).status).toBe(404)
    const forged = await app.handler(new Request(`http://localhost/chat${at(group.id)}/files`, { method: 'POST', headers: { 'x-user': 'ann', 'content-type': 'text/plain' }, body: 'x' }))
    expect(forged.status).toBe(400)
    const news = (await app.call('ann', 'POST', '/conversations', { emails: ['ben@x.io'], title: 'News', announcement: true })).body.conversation
    expect((await app.upload('ben', news.id, 'x')).status).toBe(403)
    expect(app.kept.size).toBe(0)
  })

  it('never shows a page or an SVG in the browser, whatever its type and name say', async () => {
    const app = make()
    const group = await app.start('ann', ['ben'], 'Scripts')
    for (const type of ['image/svg+xml', 'text/html', 'image/png\r\nx: y']) {
      const headers = { 'x-file-type': type.replace(/[\r\n]/g, ' '), 'x-file-name': encodeURIComponent('../a"b\r\n.html') }
      const { file } = (await app.upload('ann', group.id, '<script>', headers)).body
      expect(file.name).toBe('..a"b.html')
      const got = await app.download('ann', file.id)
      expect(got.headers.get('content-type')).toBe('application/octet-stream')
      expect(got.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''..a%22b.html")
    }
  })

  it('adds and takes back reactions, and tells the others', async () => {
    const app = make()
    const group = await app.start('ann', ['ben'], 'React')
    const { id } = (await app.send('ann', group.id, 'hi')).body.message
    const ann = await app.listen('ann')
    const react = (user: string, emoji: unknown) => app.call(user, 'POST', `/messages/${id}/reactions`, { emoji })
    await react('ben', '👍')
    await react('ben', '👍')
    await react('ann', '👩‍👩‍👧')
    await soon()
    expect(ann.events[0]).toEqual({ type: 'reaction', conversationId: group.id, messageId: id, userId: 'ben', emoji: '👍', on: true })
    const read = async () => (await app.call('ann', 'GET', `${at(group.id)}/messages`)).body.messages[0].reactions
    expect(await read()).toEqual(expect.arrayContaining([{ emoji: '👍', userIds: ['ben'] }, { emoji: '👩‍👩‍👧', userIds: ['ann'] }]))
    // an edit keeps them
    expect((await app.call('ann', 'PATCH', `/messages/${id}`, { body: 'hello' })).body.message.reactions).toHaveLength(2)
    expect((await app.call('ben', 'DELETE', `/messages/${id}/reactions/${encodeURIComponent('👍')}`)).status).toBe(200)
    expect(await read()).toEqual([{ emoji: '👩‍👩‍👧', userIds: ['ann'] }])
    for (const bad of ['hello', '1', '', 7, '<b>', '👍'.repeat(20)]) expect((await react('ben', bad)).status).toBe(400)
    expect((await react('cat', '👍')).status).toBe(404)
    await app.call('ann', 'DELETE', `/messages/${id}`)
    expect((await react('ben', '👍')).status).toBe(404)
  })

  it('can turn reactions off, and refuses them from blocked people', async () => {
    const off = make({ reactions: false })
    const chat = await off.start('cat', ['dan'])
    const { id } = (await off.send('cat', chat.id, 'hi')).body.message
    expect((await off.call('dan', 'POST', `/messages/${id}/reactions`, { emoji: '👍' })).status).toBe(404)
    const app = make()
    await app.call('cat', 'POST', '/blocks', { userId: 'dan' })
    expect((await app.call('dan', 'POST', `/messages/${id}/reactions`, { emoji: '👍' })).body.error).toBe('blocked')
    await app.call('cat', 'DELETE', '/blocks/dan')
  })

  it('finds messages, but none that the reader may not see', async () => {
    const app = make()
    const group = await app.start('ann', ['ben'], 'Search')
    const other = await app.start('ann', ['cat'], 'Other')
    await app.send('ann', group.id, 'The Needle is early')
    await app.call('ann', 'POST', `${at(group.id)}/members`, { email: 'dan@x.io' })
    await app.send('ann', group.id, 'needle 100% late')
    await app.send('ann', other.id, 'needle elsewhere')
    const gone = (await app.send('ann', group.id, 'needle deleted')).body.message
    await app.call('ann', 'DELETE', `/messages/${gone.id}`)
    const find = async (user: string, query: string) => (await app.call(user, 'GET', `/search?${query}`)).body.messages?.map((m: { body: string }) => m.body)
    expect(await find('ben', 'text=NEEDLE')).toEqual(['needle 100% late', 'The Needle is early'])
    expect(await find('dan', 'text=needle')).toEqual(['needle 100% late'])
    expect(await find('ann', `text=needle&conversation=${other.id}`)).toEqual(['needle elsewhere'])
    expect(await find('ben', `text=needle&conversation=${other.id}`)).toEqual([])
    expect(await find('ben', 'text=0%25')).toEqual(['needle 100% late'])
    expect(await find('ben', 'text=n__dle')).toEqual([])
    expect((await app.call('ben', 'GET', '/search?text=')).status).toBe(400)
  })

  it('calls afterSend once for everyone else, and survives its errors', async () => {
    const calls: { to: string[] }[] = []
    const app = make({ afterSend: sent => { calls.push(sent); throw new Error('push is down') } })
    const group = await app.start('ann', ['ben', 'cat'], 'Push')
    for (let i = 0; i < 2; i++) expect((await app.send('ann', group.id, 'hi', 'the-same')).status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.to.sort()).toEqual(['ben', 'cat'])
  })

  it('removes a person with their messages, files and reactions, and leaves the group usable', async () => {
    const app = make()
    const group = await app.start('dan', ['ben', 'cat'], 'Leaving')
    const { file } = (await app.upload('dan', group.id, 'x')).body
    await app.post('dan', group.id, { body: 'my address', files: [file.id] })
    const { id } = (await app.send('ben', group.id, 'stays')).body.message
    await app.call('dan', 'POST', `/messages/${id}/reactions`, { emoji: '👍' })
    await app.chat.removeUser('dan')
    const { messages } = (await app.call('ben', 'GET', `${at(group.id)}/messages`)).body
    expect(messages).toMatchObject([{ body: '', files: [] }, { body: 'stays', reactions: [] }])
    expect(app.kept.size).toBe(0)
    const { members } = (await app.call('ben', 'GET', at(group.id))).body.conversation
    expect(members.map((m: { userId: string }) => m.userId).sort()).toEqual(['ben', 'cat'])
    expect(members.filter((m: { role: string }) => m.role === 'owner')).toHaveLength(1)
    expect((await app.call('dan', 'GET', '/conversations')).body.conversations).toEqual([])
  })
})

it('keeps files on disk, out of git', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'chat-files-'))
  try {
    const files = new DiskFiles(path.join(dir, 'files'))
    expect(await files.read('a')).toBeNull()
    await files.save('a', new TextEncoder().encode('hi'))
    expect(new TextDecoder().decode((await files.read('a'))!)).toBe('hi')
    await files.remove('a')
    await files.remove('a')
    expect(await readdir(path.join(dir, 'files'))).toEqual(['.gitignore'])
  } finally {
    await rm(dir, { recursive: true })
  }
})

it('a message that cannot be stored gives its files back, and one file goes into one message', async () => {
  const db = await makeDb('sqlite')
  const app = makeApp(db, { files: memoryFiles().store })
  const group = await app.start('ann', ['ben'], 'Retry')
  const upload = () => app.chat.upload('ann', group.id, { name: 'a.txt', type: 'text/plain', bytes: async () => new Uint8Array([1]) })
  const { addMessage } = db
  const file = await upload()
  const send = (clientId: string, id: string) => app.call('ann', 'POST', `/conversations/${group.id}/messages`, { clientId, files: [id] })
  db.addMessage = async () => Promise.reject(new Error('connection lost'))
  expect((await send('one', file.id)).status).toBe(500)
  db.addMessage = addMessage
  expect((await send('one', file.id)).body.message.files).toHaveLength(1)
  const other = await upload()
  const both = await Promise.all([send('two', other.id), send('three', other.id)])
  expect(both.map(r => r.status).sort()).toEqual([200, 404])
})

// what is left behind when a server stops halfway. Found by packages/cli/tests/correctness
describe.each(['sqlite', 'postgres'] as const)('after a crash on %s', dialect => {
  it('a group whose owner left gets a new one', async () => {
    const db = await makeDb(dialect)
    const app = makeApp(db)
    const group = await app.start('ann', ['ben', 'cat'], 'Trip')
    await db.removeMember(group.id, 'ann') // and nothing more happened
    const { conversations } = (await app.call('cat', 'GET', '/conversations')).body
    expect(conversations[0].members.filter((m: { role: string }) => m.role === 'owner')).toHaveLength(1)
    expect((await app.call('ben', 'POST', `/conversations/${group.id}/members`, { email: 'dan@x.io' })).status).toBe(200)
  })

  it('copies on two servers use one number and one file', async () => {
    const db = await makeDb(dialect)
    const { store } = memoryFiles()
    const servers = [makeApp(db, { files: store }), makeApp(db, { files: store })]
    const group = await servers[0]!.start('ann', ['ben'], 'Twice')
    const file = await servers[0]!.chat.upload('ann', group.id, { name: 'a.txt', type: 'text/plain', bytes: async () => new Uint8Array([1]) })
    const body = { clientId: 'same', body: 'hi', files: [file.id] }
    const answers = await Promise.all(servers.map(s => s.call('ann', 'POST', `/conversations/${group.id}/messages`, body)))
    expect(answers.map(a => a.status)).toEqual([200, 200])
    expect(answers[0]!.body.message.id).toBe(answers[1]!.body.message.id)
    expect((await db.findConversation(group.id))!.lastSeq).toBe(1)
    const [message] = (await servers[1]!.call('ben', 'GET', `/conversations/${group.id}/messages`)).body.messages
    expect(message.files).toHaveLength(1)
  })
})
