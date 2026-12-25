// src/sedim/chat/check.ts
// Checks every feature of chat in your finished app: npx tsx --test {{SRC_DIR}}/sedim/chat/check.ts
// If your product leaves a feature out on purpose, remove its test.

import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { newPerson, type App } from '../people'
import { startApp, type Answer, type Person } from '../testing'

const CHAT = '{{API_BASE_PATH}}'
/** New addresses in each run, because Postgres and MySQL keep the ones of the last. */
const RUN = Date.now().toString(36)
const emails = [`ann-${RUN}@example.com`, `ben-${RUN}@example.com`, `cat-${RUN}@example.com`] as const

let app: App
let ann: Person
let ben: Person
let cat: Person
before(async () => {
  app = await startApp()
  ann = await newPerson(app, emails[0])
  ben = await newPerson(app, emails[1])
  cat = await newPerson(app, emails[2])
})
after(() => app.stop())

/** The body of the answer, or an error that names the request that was refused. */
async function ok(answer: Promise<Answer>, what: string): Promise<Answer['body']> {
  const { status, body } = await answer
  assert.ok(status >= 200 && status < 300, `${what}: ${status} ${JSON.stringify(body)}`)
  return body
}
const open = async (person: Person, body: object) => (await ok(person.post(`${CHAT}/conversations`, body), 'open a conversation')).conversation
const send = async (person: Person, id: string, body: string, more: object = {}) =>
  (await ok(person.post(`${CHAT}/conversations/${id}/messages`, { body, clientId: crypto.randomUUID(), ...more }), 'send')).message
const read = async (person: Person, id: string) => (await ok(person.get(`${CHAT}/conversations/${id}/messages`), 'read')).messages
async function arrives(events: { type: string }[], type: string) {
  for (let i = 0; i < 50 && !events.some(e => e.type === type); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(events.some(e => e.type === type), `no "${type}" event came within 5 seconds`)
}

test('one-to-one: send, receive live, read, reply', async () => {
  const chat = await open(ann, { emails: [emails[1]] })
  const events = await ben.listen(`${CHAT}/events`)
  const hello = await send(ann, chat.id, 'hello')
  await arrives(events, 'message')
  const unread = (await ok(ben.get(`${CHAT}/conversations`), 'list')).conversations.find((c: { id: string }) => c.id === chat.id).unread
  assert.equal(unread, 1)
  await ok(ben.post(`${CHAT}/conversations/${chat.id}/read`, { seq: hello.seq }), 'mark as read')
  await ok(ann.post(`${CHAT}/conversations/${chat.id}/typing`), 'typing')
  await arrives(events, 'typing')
  assert.equal((await send(ben, chat.id, 'hi', { replyTo: hello.id })).replyTo.id, hello.id)
  assert.equal((await cat.get(`${CHAT}/conversations/${chat.id}/messages`)).status, 404)
})

test('edit and delete a message', async () => {
  const chat = await open(ann, { emails: [emails[1]] })
  const message = await send(ann, chat.id, 'first')
  assert.equal((await ok(ann.patch(`${CHAT}/messages/${message.id}`, { body: 'second' }), 'edit')).message.body, 'second')
  await ok(ann.delete(`${CHAT}/messages/${message.id}`), 'delete')
  assert.ok((await read(ben, chat.id)).at(-1).deletedAt)
})

test('attachments', async () => {
  const chat = await open(ann, { emails: [emails[1]] })
  const { file } = await ok(ann.upload(`${CHAT}/conversations/${chat.id}/files`, 'notes.txt', 'some text'), 'upload')
  const message = await send(ann, chat.id, 'look', { files: [file.id] })
  assert.equal(message.files[0].name, 'notes.txt')
  assert.equal((await ben.get(`${CHAT}/files/${file.id}`)).body, 'some text')
  assert.equal((await cat.get(`${CHAT}/files/${file.id}`)).status, 404)
})

test('reactions', async () => {
  const chat = await open(ann, { emails: [emails[1]] })
  const { id } = await send(ann, chat.id, 'nice')
  await ok(ben.post(`${CHAT}/messages/${id}/reactions`, { emoji: '👍' }), 'react')
  assert.equal((await read(ann, chat.id)).at(-1).reactions[0].userIds.length, 1)
  await ok(ben.post(`${CHAT}/messages/${id}/reactions`, { emoji: '😀' }), 'another one')
  assert.equal((await read(ann, chat.id)).at(-1).reactions.length, 2)
  await ok(ben.delete(`${CHAT}/messages/${id}/reactions/${encodeURIComponent('😀')}`), 'take that one back')
  await ok(ben.delete(`${CHAT}/messages/${id}/reactions/${encodeURIComponent('👍')}`), 'take it back')
  assert.equal((await read(ann, chat.id)).at(-1).reactions.length, 0)
})

test('search', async () => {
  const chat = await open(ann, { emails: [emails[1]] })
  await send(ann, chat.id, 'the word is zebra')
  assert.equal((await ok(ben.get(`${CHAT}/search?text=ZEBRA`), 'search')).messages.length, 1)
  assert.equal((await ok(cat.get(`${CHAT}/search?text=zebra`), 'search')).messages.length, 0)
})

test('group: add and remove people, leave', async () => {
  const group = await open(ann, { emails: [emails[1]], title: 'Group' })
  await ok(ann.post(`${CHAT}/conversations/${group.id}/members`, { email: emails[2] }), 'add someone')
  await send(cat, group.id, 'I am here')
  assert.equal((await read(ben, group.id)).at(-1).body, 'I am here')
  const { me } = await ok(cat.get(`${CHAT}/conversations`), 'list')
  await ok(ann.delete(`${CHAT}/conversations/${group.id}/members/${me}`), 'remove someone')
  assert.equal((await cat.get(`${CHAT}/conversations/${group.id}/messages`)).status, 404)
  const { me: benMe } = await ok(ben.get(`${CHAT}/conversations`), 'list')
  await ok(ben.delete(`${CHAT}/conversations/${group.id}/members/${benMe}`), 'leave')
})

test('announcement: only the owner writes', async () => {
  const news = await open(ann, { emails: [emails[1]], title: 'News', announcement: true })
  await send(ann, news.id, 'news')
  const refused = await ben.post(`${CHAT}/conversations/${news.id}/messages`, { body: 'no', clientId: crypto.randomUUID() })
  assert.equal(refused.status, 403)
})

test('block and unblock', async () => {
  const chat = await open(ann, { emails: [emails[2]] })
  const { me } = await ok(cat.get(`${CHAT}/conversations`), 'list')
  await ok(ann.post(`${CHAT}/blocks`, { userId: me }), 'block')
  assert.equal((await cat.post(`${CHAT}/conversations/${chat.id}/messages`, { body: 'hey', clientId: crypto.randomUUID() })).status, 403)
  await ok(ann.delete(`${CHAT}/blocks/${me}`), 'unblock')
  await send(cat, chat.id, 'hey')
})
// #if push

test('notifications can be turned on and off', async () => {
  const ann = await newPerson(app, `push-${RUN}@example.com`)
  const { publicKey } = (await ann.get(`${CHAT}/push`)).body
  assert.equal(Buffer.from(publicKey, 'base64url').length, 65)
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/check', keys: { p256dh: publicKey, auth: 'AAAAAAAAAAAAAAAAAAAAAA' } }
  assert.equal((await ann.post(`${CHAT}/push`, { subscription })).status, 200)
  assert.equal((await ann.post(`${CHAT}/push`, { subscription, on: false })).status, 200)
})
// #endif
