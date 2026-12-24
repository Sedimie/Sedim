// Runs `npm run db:push` and `npm start` against a throwaway database, then talks HTTP.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'chat-test-'))
const port = 3900 + Math.floor(Math.random() * 500)
const base = `http://localhost:${port}`
const env = { ...process.env, DATABASE_URL: `file:${join(dir, 'db.sqlite')}`, AUTH_SECRET: 'x'.repeat(32), PORT: String(port) }
const push = () => execFileSync('npm', ['run', 'db:push'], { env, encoding: 'utf8', stdio: 'pipe' })
let server

async function start() {
  server = spawn('npm', ['start'], { env, stdio: ['ignore', 'inherit', 'inherit'], detached: true })
  for (let i = 0; i < 100; i++) {
    try { await fetch(base); return } catch { await new Promise(r => setTimeout(r, 100)) }
  }
  throw new Error('server did not start')
}
const stop = async () => {
  const gone = new Promise(r => server.once('exit', r))
  process.kill(-server.pid)
  await gone
}

before(async () => { push(); await start() })
after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }) })

async function signup(email) {
  const csrf = await fetch(`${base}/auth/csrf-token`)
  const { token } = await csrf.json()
  const res = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': token, cookie: csrf.headers.getSetCookie()[0].split(';')[0] },
    body: JSON.stringify({ email, password: 'correct horse battery' }),
  })
  assert.equal(res.status, 201)
  const { user } = await res.json()
  const cookie = res.headers.getSetCookie().find(c => c.startsWith('auth_session=')).split(';')[0]
  const call = async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    return { status: r.status, ...(await r.json()) }
  }
  return { ...user, cookie, call, csrf: { token, cookie: csrf.headers.getSetCookie()[0].split(';')[0] } }
}

async function listen(who) {
  const abort = new AbortController()
  const res = await fetch(`${base}/chat/events`, { headers: { cookie: who.cookie }, signal: abort.signal })
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  const events = []
  const state = { events, ended: false, close: () => abort.abort() }
  ;(async () => {
    let buffer = ''
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      const parts = buffer.split('\n\n')
      buffer = parts.pop()
      for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6)))
    }
    state.ended = true
  })().catch(() => {})
  return state
}
const settle = () => new Promise(r => setTimeout(r, 200))

let ann, bob, cat, eve, direct, group
let n = 0
const send = (who, conv, body, extra) => who.call('POST', `/chat/conversations/${conv}/messages`, { body, clientId: `c${n++}`, ...extra })
const history = async (who, conv, query = '') => (await who.call('GET', `/chat/conversations/${conv}/messages${query}`)).messages
const conversation = async (who, id) => (await who.call('GET', '/chat/conversations')).conversations.find(c => c.id === id)

test('every route needs a session', async () => {
  for (const [method, path] of [['GET', '/chat/conversations'], ['POST', '/chat/conversations'], ['GET', '/chat/events'],
    ['PATCH', '/chat/messages/x'], ['DELETE', '/chat/messages/x'], ['POST', '/chat/conversations/x/read']]) {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{bad' })
    assert.equal(r.status, 401, `${method} ${path}`)
    assert.equal(typeof (await r.json()).error, 'string')
  }
})

test('conversations stay within one company', async () => {
  ;[ann, bob, cat, eve] = await Promise.all(['ann@acme.test', 'bob@acme.test', 'cat@acme.test', 'eve@evil.test'].map(signup))
  const create = body => ann.call('POST', '/chat/conversations', body)
  assert.equal((await create({ emails: [eve.email] })).status, 403)
  assert.equal((await create({ emails: ['nobody@evil.test'] })).status, 403)
  assert.equal((await create({ emails: ['nobody@acme.test'] })).status, 404)
  assert.equal((await create({ emails: [ann.email] })).status, 400)
  assert.equal((await create({ emails: [bob.email, cat.email] })).status, 400)
  assert.equal((await create({ emails: [bob.email], title: '  ' })).status, 400)
  assert.equal((await create('{bad')).status, 400)

  const both = await Promise.all([create({ emails: ['BOB@acme.test'] }), bob.call('POST', '/chat/conversations', { emails: [ann.email] })])
  direct = both[0].conversation.id
  assert.equal(both[1].conversation.id, direct)
  assert.equal((await ann.call('POST', `/chat/conversations/${direct}/members`, { email: cat.email })).status, 400)
  assert.equal((await ann.call('DELETE', `/chat/conversations/${direct}/members/${ann.id}`)).status, 400)
  assert.equal((await cat.call('GET', `/chat/conversations/${direct}/messages`)).status, 404)
  assert.equal((await send(cat, direct, 'hi')).status, 404)
})

test('sending: limits, retries, order, unread, events', async () => {
  const stream = await listen(bob)
  const outsider = await listen(cat)
  for (const body of ['', 'a'.repeat(4001), 5, 'a\0b']) assert.equal((await send(ann, direct, body)).status, 400)
  assert.equal((await ann.call('POST', `/chat/conversations/${direct}/messages`, { body: 'x', clientId: 'no-dash' })).status, 400)
  assert.equal((await send(ann, direct, '😀'.repeat(4000))).status, 201)

  const retries = await Promise.all(Array.from({ length: 5 }, () =>
    ann.call('POST', `/chat/conversations/${direct}/messages`, { body: 'once', clientId: 'same' })))
  assert.equal(new Set(retries.map(r => r.message.id)).size, 1)
  await Promise.all(Array.from({ length: 60 }, (_, i) => send(i % 2 ? ann : bob, direct, `m${i}`)))

  const page = await history(ann, direct)
  assert.deepEqual(page.map(m => m.seq), Array.from({ length: 50 }, (_, i) => i + 13))
  assert.equal((await history(ann, direct, '?before=13')).length, 12)
  assert.equal((await ann.call('GET', `/chat/conversations/${direct}/messages?before=abc`)).status, 400)

  await settle()
  assert.deepEqual(stream.events.map(e => e.message.seq), Array.from({ length: 62 }, (_, i) => i + 1))
  assert.equal(outsider.events.length, 0)

  assert.equal((await conversation(bob, direct)).unread, 32)
  await bob.call('POST', `/chat/conversations/${direct}/read`, { seq: 1e9 })
  assert.equal((await conversation(bob, direct)).unread, 0)
  await send(ann, direct, 'after')
  await bob.call('POST', `/chat/conversations/${direct}/read`, { seq: 0 })
  assert.equal((await conversation(bob, direct)).unread, 1)
  stream.close()
  outsider.close()
})

test('groups: owner, history of newcomers, removal', async () => {
  group = (await ann.call('POST', '/chat/conversations', { emails: [bob.email], title: 'Team' })).conversation.id
  const secret = (await send(ann, group, 'secret')).message
  assert.equal((await bob.call('POST', `/chat/conversations/${group}/members`, { email: cat.email })).status, 403)
  assert.equal((await ann.call('POST', `/chat/conversations/${group}/members`, { email: eve.email })).status, 403)
  assert.equal((await ann.call('POST', `/chat/conversations/${group}/members`, { email: cat.email })).status, 200)
  assert.equal((await conversation(cat, group)).lastMessage, null)
  assert.equal((await conversation(cat, group)).unread, 0)
  assert.equal((await send(cat, group, 'quote it', { replyTo: secret.id })).status, 400)
  assert.equal((await send(ann, direct, 'other chat', { replyTo: secret.id })).status, 400)

  const annStream = await listen(ann)
  const catStream = await listen(cat)
  const reply = (await send(bob, group, 'answer', { replyTo: secret.id })).message
  assert.deepEqual(reply.replyTo, { id: secret.id, body: 'secret' })
  assert.deepEqual((await history(cat, group)).map(m => [m.body, m.replyTo]), [['answer', { id: secret.id, body: '' }]])
  assert.equal((await cat.call('PATCH', `/chat/messages/${secret.id}`, { body: 'x' })).status, 404)
  await ann.call('PATCH', `/chat/messages/${secret.id}`, { body: 'secret 2' })
  await settle()
  assert.doesNotMatch(JSON.stringify(catStream.events), /secret/)
  assert.deepEqual(annStream.events.map(e => e.type), ['message', 'message-changed'])

  assert.equal((await bob.call('PATCH', `/chat/messages/${secret.id}`, { body: 'x' })).status, 403)
  assert.equal((await bob.call('DELETE', `/chat/messages/${secret.id}`)).status, 403)
  assert.equal((await ann.call('DELETE', `/chat/messages/${secret.id}`)).status, 200)
  assert.equal((await ann.call('PATCH', `/chat/messages/${secret.id}`, { body: 'x' })).status, 409)
  const [gone, answer] = await history(bob, group)
  assert.equal(gone.body, '')
  assert.ok(gone.deletedAt)
  assert.equal(answer.replyTo.body, '')

  assert.equal((await bob.call('DELETE', `/chat/conversations/${group}/members/${cat.id}`)).status, 403)
  assert.equal((await ann.call('DELETE', `/chat/conversations/${group}/members/${cat.id}`)).status, 200)
  catStream.events.length = 0
  await send(ann, group, 'without cat')
  await settle()
  assert.equal(catStream.events.length, 0)
  assert.equal(await conversation(cat, group), undefined)

  // the owner leaves: bob takes over
  assert.equal((await ann.call('DELETE', `/chat/conversations/${group}/members/${ann.id}`)).status, 200)
  assert.equal((await bob.call('POST', `/chat/conversations/${group}/members`, { email: cat.email })).status, 200)
  assert.deepEqual(await history(cat, group), [])
  annStream.close()
  catStream.close()
})

test('latest activity comes first', async () => {
  await send(ann, direct, 'bump')
  const { conversations } = await ann.call('GET', '/chat/conversations')
  assert.equal(conversations[0].id, direct)
  assert.equal(conversations[0].lastMessage.body, 'bump')
})

test('logging out ends the event stream before anything more is sent', async () => {
  const stream = await listen(bob)
  const res = await fetch(`${base}/auth/logout`, {
    method: 'POST', headers: { cookie: `${bob.cookie}; ${bob.csrf.cookie}`, 'x-csrf-token': bob.csrf.token },
  })
  assert.equal(res.status, 200)
  await send(ann, direct, 'private')
  await settle()
  assert.equal(stream.events.length, 0)
  assert.ok(stream.ended)
})

test('a second db:push and a restart keep the data', async () => {
  const count = (await history(ann, direct)).at(-1).seq
  await stop()
  push()
  await start()
  assert.equal((await history(ann, direct)).at(-1).seq, count)
})
