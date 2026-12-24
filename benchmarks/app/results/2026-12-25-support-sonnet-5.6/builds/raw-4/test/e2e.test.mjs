// End-to-end: creates a database with `db:push`, starts the server and talks to it over HTTP.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'chat-e2e-'))
const port = 4100 + Math.floor(Math.random() * 800)
const base = `http://127.0.0.1:${port}`
const env = {
  ...process.env, PORT: String(port), DATABASE_URL: `file:${join(dir, 'app.db')}`,
  AUTH_SECRET: 'test-secret-test-secret-test-secret', TEAM_DOMAIN: 'team.test', MAIL_FILE: join(dir, 'mail.jsonl'),
}
let server

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' }) // must be repeatable
  server = spawn('node_modules/.bin/tsx', ['src/server.ts'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => String(d).includes('Listening') && resolve())
    server.on('exit', () => reject(new Error('server exited')))
  })
})
after(() => {
  server.kill()
  rmSync(dir, { recursive: true, force: true })
})

const mails = () => readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

function client() {
  const jar = new Map()
  let csrf
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
  async function call(method, path, body, headers = {}) {
    if (path.startsWith('/auth') && method === 'POST') {
      csrf ??= (await call('GET', '/auth/csrf-token')).body.token
      headers = { 'x-csrf-token': csrf, ...headers }
    }
    const res = await fetch(base + path, {
      method,
      headers: { cookie: cookie(), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body),
    })
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=')
      value ? jar.set(name, value) : jar.delete(name)
    }
    return { status: res.status, body: await res.json() }
  }
  async function events() {
    const abort = new AbortController()
    const res = await fetch(`${base}/chat/events`, { headers: { cookie: cookie() }, signal: abort.signal })
    const seen = []
    let closed = false
    ;(async () => {
      let text = ''
      for await (const chunk of res.body) {
        text += Buffer.from(chunk).toString()
        const parts = text.split('\n\n')
        text = parts.pop()
        for (const part of parts) if (part.startsWith('data: ')) seen.push(JSON.parse(part.slice(6)))
      }
      closed = true
    })().catch(() => {})
    return { status: res.status, seen, isClosed: () => closed, stop: () => abort.abort() }
  }
  return { call, events }
}

async function signup(email, name = email.split('@')[0]) {
  const c = client()
  const res = await c.call('POST', '/auth/signup', { email, name, password: 'correct horse', acceptTerms: true })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  c.id = res.body.user.id
  c.email = email
  return c
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 100))

function totp(secret, offset = 0) {
  let bits = ''
  for (const ch of secret) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

test('signup, csrf and /me', async () => {
  const c = client()
  const input = { email: 'New@Team.test', password: 'correct horse', name: 'New', acceptTerms: true }
  assert.equal((await c.call('POST', '/auth/signup', input, { 'x-csrf-token': 'wrong' })).status, 403)
  assert.equal((await c.call('POST', '/auth/signup', { ...input, acceptTerms: 'true' })).status, 400)
  assert.equal((await c.call('POST', '/auth/signup', { ...input, name: 'x'.repeat(61) })).status, 400)
  assert.equal((await c.call('GET', '/me')).status, 401)
  assert.equal((await c.call('POST', '/auth/signup', input)).status, 201)
  assert.equal((await client().call('POST', '/auth/signup', input)).status, 409)
  const me = (await c.call('GET', '/me')).body
  assert.deepEqual([me.email, me.name, me.isTeam], ['new@team.test', 'New', true])
  const welcome = mails().filter((m) => m.to === 'new@team.test')
  assert.equal(welcome.length, 1)
  assert.equal(welcome[0].subject, 'Welcome')
  assert.match(welcome[0].text, /New/)
  assert.equal((await (await signup('sub@x.team.test')).call('GET', '/me')).body.isTeam, false)
  assert.equal((await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400)
})

test('two-factor, backup codes, sessions and password reset', async () => {
  const a = await signup('two@team.test')
  const setup = (await a.call('POST', '/auth/totp/setup')).body
  assert.equal((await a.call('POST', '/auth/totp/enable', { setupToken: setup.setupToken, code: 'nope' })).status, 400)
  const enabled = await a.call('POST', '/auth/totp/enable', { setupToken: setup.setupToken, code: totp(setup.secret) })
  assert.equal(enabled.status, 200)
  const [backup] = enabled.body.backupCodes

  const login = { email: a.email, password: 'correct horse' }
  const b = client()
  assert.deepEqual((await b.call('POST', '/auth/login', login)).body, { requiresTotp: true })
  assert.equal((await b.call('GET', '/me')).status, 401)
  assert.equal((await b.call('GET', '/chat/conversations')).status, 401)
  const code = totp(setup.secret)
  assert.equal((await b.call('POST', '/auth/totp/verify', { code })).status, 200)
  assert.equal((await b.call('GET', '/auth/session')).status, 200)

  const c = client()
  await c.call('POST', '/auth/login', login)
  assert.equal((await c.call('POST', '/auth/totp/verify', { code })).status, 401, 'a code works once')
  assert.equal((await c.call('POST', '/auth/totp/backup', { code: backup })).status, 200)
  const d = client()
  await d.call('POST', '/auth/login', login)
  assert.equal((await d.call('POST', '/auth/totp/backup', { code: backup })).status, 401)

  const list = (await a.call('GET', '/auth/sessions')).body.sessions
  assert.equal(list.length, 3)
  const stranger = await signup('stranger@else.test')
  assert.equal((await stranger.call('POST', '/auth/sessions/revoke', { sessionId: list[0].id })).status, 404)
  const stream = await c.events()
  const [newest] = list // c logged in last
  assert.equal((await a.call('POST', '/auth/sessions/revoke', { sessionId: newest.id })).status, 200)
  await pause()
  assert.equal((await c.call('GET', '/me')).status, 401)
  assert.equal(stream.isClosed(), true)

  assert.equal((await client().call('POST', '/auth/password-reset/request', { email: a.email })).status, 200)
  assert.equal((await client().call('POST', '/auth/password-reset/request', { email: 'nobody@else.test' })).status, 200)
  const token = mails().findLast((m) => m.to === a.email).text.match(/token=([\w-]+)/)[1]
  const confirm = { token, password: 'battery staple' }
  assert.equal((await client().call('POST', '/auth/password-reset/confirm', confirm)).status, 200)
  assert.equal((await client().call('POST', '/auth/password-reset/confirm', confirm)).status, 400)
  assert.equal((await a.call('GET', '/me')).status, 401)
  assert.equal((await client().call('POST', '/auth/login', login)).status, 401)
  assert.deepEqual((await client().call('POST', '/auth/login', { ...login, password: 'battery staple' })).body, { requiresTotp: true })

  assert.equal((await stranger.call('POST', '/auth/logout')).status, 200)
  assert.equal((await stranger.call('GET', '/auth/session')).status, 401)
})

test('chat rules', async () => {
  const owner = await signup('owner@team.test')
  const guest = await signup('guest@else.test')
  const other = await signup('other@else.test')
  const late = await signup('late@else.test')

  const start = (who, emails, title) => who.call('POST', '/chat/conversations', { emails, title })
  assert.equal((await start(guest, [other.email])).status, 403)
  assert.equal((await start(guest, ['missing@else.test'])).status, 403)
  assert.equal((await start(owner, ['missing@else.test'])).status, 404)
  assert.equal((await start(owner, [guest.email, other.email])).status, 400)
  const direct = await start(guest, [owner.email])
  assert.equal(direct.status, 201)
  assert.equal((await start(owner, [guest.email])).body.conversation.id, direct.body.conversation.id)
  assert.deepEqual(Object.keys(direct.body.conversation.members[0]).sort(), ['name', 'userId'])

  const group = (await start(owner, [guest.email], 'Plans')).body.conversation
  const path = `/chat/conversations/${group.id}`
  const stream = await guest.events()
  const outsider = await other.events()
  const send = (who, body, clientId, replyTo) => who.call('POST', `${path}/messages`, { body, clientId, replyTo })

  assert.equal((await send(owner, '', 'e1')).status, 400)
  assert.equal((await send(owner, 'x'.repeat(1001), 'e2')).status, 400)
  const first = (await send(owner, 'card 4111 1111-1111 1111 ok', 'c1')).body.message
  assert.equal(first.body, 'card [card removed] ok')
  assert.equal((await send(owner, 'different', 'c1')).body.message.id, first.id)
  const two = (await send(owner, '4111111111111111 5500 0000 0000 0004', 'c2')).body.message
  assert.doesNotMatch(two.body, /\d/)
  assert.equal((await send(owner, 'order 123456789012', 'c3')).body.message.body, 'order 123456789012')
  await pause()
  assert.equal(stream.seen.filter((e) => e.type === 'message').length, 3)
  assert.equal(outsider.seen.length, 0)
  assert.equal((await other.call('GET', `${path}/messages`)).status, 404)

  assert.equal((await guest.call('GET', '/chat/conversations')).body.conversations[0].unread, 3)
  assert.equal((await guest.call('POST', `${path}/read`, { seq: two.seq })).status, 200)
  assert.equal((await guest.call('GET', '/chat/conversations')).body.conversations[0].unread, 1)

  assert.equal((await guest.call('POST', `${path}/members`, { email: owner.email })).status, 403)
  assert.equal((await owner.call('POST', `${path}/members`, { email: late.email })).status, 200)
  assert.deepEqual((await late.call('GET', `${path}/messages`)).body.messages, [])
  const reply = (await send(guest, 'answer', 'g1', first.id)).body.message
  assert.equal(reply.replyTo.body, first.body)
  const [lateView] = (await late.call('GET', `${path}/messages`)).body.messages
  assert.deepEqual(lateView.replyTo, { id: first.id, body: '' }, 'no old text through quotes')
  assert.equal((await send(late, 'x', 'l1', first.id)).status, 400)

  assert.equal((await guest.call('PATCH', `/chat/messages/${first.id}`, { body: 'no' })).status, 403)
  const edited = await owner.call('PATCH', `/chat/messages/${first.id}`, { body: '4111111111111111' })
  assert.equal(edited.body.message.body, '[card removed]')
  assert.equal((await owner.call('DELETE', `/chat/messages/${first.id}`)).status, 200)
  const all = (await guest.call('GET', `${path}/messages`)).body.messages
  assert.equal(all[0].body, '')
  assert.ok(all[0].deletedAt)
  assert.equal(all.at(-1).replyTo.body, '')
  await pause()
  assert.equal(stream.seen.filter((e) => e.type === 'message-changed').length, 2)

  assert.equal((await owner.call('DELETE', `${path}/members/${guest.id}`)).status, 200)
  const before = stream.seen.length
  await send(owner, 'after removal', 'c4')
  await pause()
  assert.equal(stream.seen.length, before)
  assert.equal((await late.call('DELETE', `${path}/members/${late.id}`)).status, 200)
  stream.stop()
  outsider.stop()
})

test('paging and concurrent sends', async () => {
  const a = await signup('pa@team.test')
  const b = await signup('pb@team.test')
  const { id } = (await a.call('POST', '/chat/conversations', { emails: [b.email] })).body.conversation
  const path = `/chat/conversations/${id}/messages`
  const sends = Array.from({ length: 60 }, (_, i) => a.call('POST', path, { body: `m${i}`, clientId: `k${i % 55}` }))
  assert.ok((await Promise.all(sends)).every((r) => r.status < 300))
  const page = (await b.call('GET', path)).body.messages
  assert.deepEqual(page.map((m) => m.seq), Array.from({ length: 50 }, (_, i) => i + 6))
  assert.equal((await b.call('GET', `${path}?before=6`)).body.messages.length, 5)
})

test('password guessing is slowed down', async () => {
  const statuses = []
  for (let i = 0; i < 11; i++) {
    statuses.push((await client().call('POST', '/auth/login', { email: 'pa@team.test', password: 'wrong-guess' })).status)
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})
