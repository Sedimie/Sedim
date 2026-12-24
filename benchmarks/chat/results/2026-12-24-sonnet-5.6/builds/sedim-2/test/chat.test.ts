// Runs the real server on an empty database and talks to it over HTTP:  npm test
import assert from 'node:assert/strict'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const dir = mkdtempSync(join(tmpdir(), 'chat-test-'))
const port = 20000 + Math.floor(Math.random() * 20000)
const base = `http://localhost:${port}`
const env = { ...process.env, DATABASE_URL: `file:${join(dir, 'db.sqlite')}`, AUTH_SECRET: 'x'.repeat(40), PORT: String(port) }
let server: ChildProcess

before(async () => {
  execSync('npm run db:push', { env, stdio: 'pipe' })
  // a second push of the same schema must work too, as on every deployment
  execSync('npm run db:push', { env, stdio: 'pipe' })
  server = spawn('npm', ['start'], { env, stdio: 'inherit', detached: true })
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then(() => true, () => false)) return
    await sleep(100)
  }
  throw new Error('server did not start')
})
after(() => {
  process.kill(-server.pid!)
  rmSync(dir, { recursive: true, force: true })
})

type Json = Record<string, any>

async function call(cookie: string, method: string, path: string, body?: unknown, raw?: string) {
  const sent = raw ?? (body === undefined ? undefined : JSON.stringify(body))
  const res = await fetch(base + path, {
    method,
    headers: { cookie, ...(sent === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(sent === undefined ? {} : { body: sent }),
  })
  return { status: res.status, body: (await res.json()) as Json }
}

async function signup(email: string) {
  const csrf = await fetch(`${base}/auth/csrf-token`)
  const { token } = (await csrf.json()) as { token: string }
  const csrfCookie = csrf.headers.getSetCookie()[0]!.split(';')[0]!
  const res = await fetch(`${base}/auth/signup`, {
    method: 'POST',
    headers: { cookie: csrfCookie, 'x-csrf-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct horse battery' }),
  })
  assert.equal(res.status, 201)
  const cookie = res.headers.getSetCookie().find(c => c.startsWith('auth_session='))!.split(';')[0]!
  const { user } = (await res.json()) as { user: { id: string } }
  return { email, cookie, id: user.id }
}

async function listen(cookie: string) {
  const abort = new AbortController()
  const res = await fetch(`${base}/chat/events`, { headers: { cookie }, signal: abort.signal })
  assert.equal(res.status, 200)
  const events: Json[] = []
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      text += decoder.decode(value, { stream: true })
      const parts = text.split('\n\n')
      text = parts.pop()!
      for (const line of parts.flatMap(p => p.split('\n'))) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)))
    }
  })().catch(() => {})
  return { events, stop: () => abort.abort() }
}

let n = 0
const send = (cookie: string, id: string, body: string, extra: Json = {}) =>
  call(cookie, 'POST', `/chat/conversations/${id}/messages`, { body, clientId: `c${++n}`, ...extra })

test('chat', async () => {
  const [ann, bob, cat, eve] = await Promise.all(['ann@acme.test', 'bob@acme.test', 'cat@acme.test', 'eve@other.test'].map(signup))
  const start = (who: typeof ann, emails: string[], title?: string) =>
    call(who!.cookie, 'POST', '/chat/conversations', { emails, title })
  const list = async (who: typeof ann) => (await call(who!.cookie, 'GET', '/chat/conversations')).body.conversations as Json[]
  const history = async (who: typeof ann, id: string, query = '') =>
    (await call(who!.cookie, 'GET', `/chat/conversations/${id}/messages${query}`)).body.messages as Json[]

  // login
  assert.equal((await call('', 'GET', '/chat/conversations')).status, 401)
  assert.equal((await call('', 'POST', '/chat/conversations', undefined, '{broken')).status, 401)
  assert.equal((await call('auth_session=%', 'GET', '/chat/conversations')).status, 401)
  assert.equal((await call(ann!.cookie, 'POST', '/chat/conversations', undefined, '{broken')).status, 400)
  const big = await call(ann!.cookie, 'POST', '/chat/conversations', undefined, `"${'a'.repeat(200_000)}"`)
  assert.deepEqual([big.status, big.body], [413, { error: 'too-long' }])

  // one-to-one, also when both start at once, and only inside one domain
  const both = await Promise.all([start(ann, [bob!.email]), start(bob, ['ANN@acme.test'])])
  assert.equal(both[0].body.conversation.id, both[1].body.conversation.id)
  const direct = both[0].body.conversation.id as string
  assert.equal((await start(ann, [eve!.email])).status, 404)
  assert.equal((await start(eve, [ann!.email])).status, 404)
  assert.equal((await start(ann, [bob!.email, cat!.email])).status, 400)

  // messages, retries, events
  const stream = await listen(bob!.cookie)
  const first = await Promise.all(
    [1, 2, 3].map(() => call(ann!.cookie, 'POST', `/chat/conversations/${direct}/messages`, { body: ' hi ', clientId: 'same' })),
  )
  assert.equal(new Set(first.map(r => r.body.message.id)).size, 1)
  assert.deepEqual(Object.keys(first[0]!.body.message).sort(),
    ['body', 'conversationId', 'createdAt', 'deletedAt', 'editedAt', 'id', 'replyTo', 'senderId', 'seq'])
  assert.equal(first[0]!.body.message.body, ' hi ')
  const many = await Promise.all(Array.from({ length: 54 }, (_, i) => send(ann!.cookie, direct, `m${i}`)))
  assert.deepEqual(many.map(r => r.body.message.seq).sort((a, b) => a - b), Array.from({ length: 54 }, (_, i) => i + 2))
  assert.equal((await history(bob, direct)).length, 50)
  assert.deepEqual((await history(bob, direct, '?before=6')).map(m => m.seq), [1, 2, 3, 4, 5])
  assert.equal((await list(bob))[0]!.unread, 55)
  assert.equal((await list(ann))[0]!.unread, 0)
  // answering does not mark what came before as read
  await send(bob!.cookie, direct, 'yo')
  assert.equal((await list(bob))[0]!.unread, 55)
  await call(bob!.cookie, 'POST', `/chat/conversations/${direct}/read`, { seq: 1000 })
  assert.equal((await list(bob))[0]!.unread, 0)
  await sleep(100)
  assert.equal(stream.events.filter(e => e.type === 'message').length, 56)
  assert.equal((await send(ann!.cookie, direct, 'x', { clientId: 'no-dashes' })).status, 400)
  assert.equal((await send(ann!.cookie, direct, 'x'.repeat(4001))).status, 413)
  assert.equal((await send(ann!.cookie, direct, '😀'.repeat(4000))).status, 200)
  assert.equal((await send(ann!.cookie, direct, '   ')).status, 400)
  assert.equal((await send(eve!.cookie, direct, 'x')).status, 404)

  // groups: replies, joining later, ownership
  const group = (await start(ann, [bob!.email], 'Team')).body.conversation.id as string
  const old = (await send(ann!.cookie, group, 'secret plan')).body.message
  const members = `/chat/conversations/${group}/members`
  assert.equal((await call(bob!.cookie, 'POST', members, { email: cat!.email })).status, 403)
  assert.equal((await call(ann!.cookie, 'POST', members, { email: eve!.email })).status, 404)
  assert.equal((await call(ann!.cookie, 'POST', members, { email: cat!.email })).status, 200)
  const late = await listen(cat!.cookie)
  assert.equal((await list(cat))[0]!.lastMessage, null)
  assert.equal((await send(cat!.cookie, group, 'x', { replyTo: old.id })).status, 400)
  assert.equal((await send(ann!.cookie, direct, 'x', { replyTo: old.id })).status, 400)
  const reply = (await send(bob!.cookie, group, 'agreed', { replyTo: old.id })).body.message
  assert.deepEqual(reply.replyTo, { id: old.id, body: 'secret plan' })
  assert.deepEqual((await history(cat, group)).map(m => [m.body, m.replyTo]), [['agreed', { id: old.id, body: '' }]])
  assert.equal((await list(cat))[0]!.lastMessage.replyTo.body, '')
  assert.equal((await call(ann!.cookie, 'PATCH', `/chat/messages/${old.id}`, { body: 'new secret' })).status, 200)
  await sleep(100)
  assert.ok(late.events.some(e => e.type === 'message'))
  assert.ok(!JSON.stringify(late.events).includes('secret'))

  // only your own messages change, and deleted text is gone everywhere
  assert.equal((await call(ann!.cookie, 'DELETE', `/chat/messages/${reply.id}`)).status, 403)
  assert.equal((await call(bob!.cookie, 'PATCH', `/chat/messages/${old.id}`, { body: 'x' })).status, 403)
  assert.equal((await call(ann!.cookie, 'DELETE', `/chat/messages/${old.id}`)).status, 200)
  const [gone, answer] = await history(bob, group)
  assert.equal(gone!.body, '')
  assert.ok(gone!.deletedAt)
  assert.equal(answer!.replyTo.body, '')
  assert.equal((await list(ann))[0]!.id, group)

  // removing and leaving
  assert.equal((await call(ann!.cookie, 'DELETE', `${members}/${cat!.id}`)).status, 200)
  assert.equal((await call(cat!.cookie, 'GET', `/chat/conversations/${group}/messages`)).status, 404)
  assert.equal((await call(bob!.cookie, 'DELETE', `${members}/${bob!.id}`)).status, 200)
  assert.equal((await list(bob)).length, 1)

  stream.stop()
  late.stop()

  // deploying again runs db:push on a database with data in it
  const kept = [await list(ann), await history(ann, direct)]
  execSync('npm run db:push', { env, stdio: 'pipe' })
  assert.deepEqual([await list(ann), await history(ann, direct)], kept)

  // signing out ends the access
  const csrf = await fetch(`${base}/auth/csrf-token`)
  const { token } = (await csrf.json()) as { token: string }
  await fetch(`${base}/auth/logout`, {
    method: 'POST',
    headers: { cookie: `${ann!.cookie}; ${csrf.headers.getSetCookie()[0]!.split(';')[0]}`, 'x-csrf-token': token },
  })
  assert.equal((await call(ann!.cookie, 'GET', '/chat/conversations')).status, 401)
})
