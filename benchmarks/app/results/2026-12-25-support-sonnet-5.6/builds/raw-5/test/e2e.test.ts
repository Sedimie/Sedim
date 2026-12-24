import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { redactCards } from '../src/redact'

const dir = mkdtempSync(join(tmpdir(), 'chat-test-'))
const PORT = 4000 + (process.pid % 1000)
const BASE = `http://127.0.0.1:${PORT}`
const env = {
  ...process.env,
  PORT: String(PORT),
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  AUTH_SECRET: 'test-secret-that-is-long-enough-for-anything',
  TEAM_DOMAIN: 'team.test',
  MAIL_FILE: join(dir, 'mail.jsonl'),
}
let server: ChildProcess

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  // A second push on an existing database must also work.
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  server = spawn('node', ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve) => server.stdout!.once('data', resolve))
})
after(() => {
  server.kill()
  rmSync(dir, { recursive: true, force: true })
})

class Client {
  cookies = new Map<string, string>()
  csrf = ''
  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(path.startsWith('/auth') && this.csrf ? { 'x-csrf-token': this.csrf } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0]!.split('=') as [string, string]
      this.cookies.set(name, value)
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  async start() {
    this.csrf = (await this.call('GET', '/auth/csrf-token')).body.token
    return this
  }
}

const mails = () =>
  readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, string>)

async function signup(email: string, name = email.split('@')[0]) {
  const client = await new Client().start()
  const res = await client.call('POST', '/auth/signup', { email, password: 'password123', name, acceptTerms: true })
  assert.equal(res.status, 201)
  return { client, id: res.body.user.id as string, email }
}

function totp(secret: string, offset = 0) {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset))
  const h = createHmac('sha1', key).update(counter).digest()
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

async function listen(client: Client) {
  const abort = new AbortController()
  const res = await fetch(`${BASE}/chat/events`, {
    headers: { cookie: `session=${client.cookies.get('session')}` },
    signal: abort.signal,
  })
  assert.equal(res.status, 200)
  const events: any[] = []
  const state = { ended: false }
  void (async () => {
    let buffer = ''
    for await (const chunk of res.body!) {
      buffer += Buffer.from(chunk).toString()
      const parts = buffer.split('\n\n')
      buffer = parts.pop()!
      for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6)))
    }
    state.ended = true
  })().catch(() => {})
  return { events, state, close: () => abort.abort() }
}
const tick = () => new Promise((r) => setTimeout(r, 150))

test('card numbers are removed', () => {
  const gone = '[card removed]'
  assert.equal(redactCards('pay 4111111111111111 now'), `pay ${gone} now`)
  assert.equal(redactCards('4111 1111-1111 1111.'), `${gone}.`)
  assert.equal(redactCards('1234567890123'), gone)
  assert.equal(redactCards('123456789012'), '123456789012')
  assert.equal(redactCards('12345678901234567890'), '12345678901234567890')
  assert.ok(!redactCards('4111 1111 1111 1111 2027 123').includes('4111'))
  assert.equal(redactCards('4111 1111 1111 1111 5500 0000 0000 0004'), gone)
})

test('signup, sessions, CSRF', async () => {
  const c = await new Client().start()
  const base = { email: 'v@x.test', password: 'password123', name: 'V', acceptTerms: true }
  for (const bad of [{ name: '' }, { name: 'a'.repeat(61) }, { acceptTerms: 'true' }, { email: 'nope' }]) {
    assert.equal((await c.call('POST', '/auth/signup', { ...base, ...bad })).status, 400)
  }
  assert.equal((await c.call('POST', '/auth/signup', base, { 'x-csrf-token': 'wrong' })).status, 403)
  assert.equal((await c.call('GET', '/me')).status, 401)
  assert.equal((await c.call('POST', '/auth/signup', base)).status, 201)
  assert.equal((await c.call('POST', '/auth/signup', { ...base, email: 'V@X.test' })).status, 409)
  assert.equal(mails().filter((m) => m['to'] === 'v@x.test' && m['subject'] === 'Welcome').length, 1)
  assert.deepEqual((await c.call('GET', '/me')).body.isTeam, false)

  const other = await new Client().start()
  assert.equal((await other.call('POST', '/auth/login', { email: 'v@x.test', password: 'nope-nope' })).status, 401)
  assert.equal((await other.call('POST', '/auth/login', base)).status, 200)
  const list = (await c.call('GET', '/auth/sessions')).body.sessions
  assert.equal(list.length, 2)
  const stream = await listen(other)
  await c.call('POST', '/auth/sessions/revoke', { sessionId: list[1].id })
  await tick()
  assert.equal(stream.state.ended, true)
  assert.equal((await other.call('GET', '/auth/session')).status, 401)
  await c.call('POST', '/auth/logout')
  assert.equal((await c.call('GET', '/me')).status, 401)
})

test('two-factor and password reset', async () => {
  const { client, email } = await signup('totp@x.test')
  const setup = (await client.call('POST', '/auth/totp/setup')).body
  const enable = (code: string) => client.call('POST', '/auth/totp/enable', { setupToken: setup.setupToken, code })
  assert.equal((await enable('abc')).status, 400)
  const codes: string[] = (await enable(totp(setup.secret))).body.backupCodes

  const login = async (password = 'password123') => {
    const c = await new Client().start()
    assert.deepEqual((await c.call('POST', '/auth/login', { email, password })).body, { requiresTotp: true })
    assert.equal((await c.call('GET', '/me')).status, 401)
    return c
  }
  const a = await login()
  const code = totp(setup.secret)
  assert.equal((await a.call('POST', '/auth/totp/verify', { code })).status, 200)
  assert.equal((await a.call('GET', '/me')).status, 200)
  assert.equal((await (await login()).call('POST', '/auth/totp/verify', { code })).status, 401)
  assert.equal((await (await login()).call('POST', '/auth/totp/backup', { code: codes[0] })).status, 200)
  assert.equal((await (await login()).call('POST', '/auth/totp/backup', { code: codes[0] })).status, 401)

  assert.equal((await a.call('POST', '/auth/password-reset/request', { email: 'nobody@x.test' })).status, 200)
  await a.call('POST', '/auth/password-reset/request', { email })
  const token = mails().at(-1)!['text']!.match(/token=([\w-]+)/)![1]
  const confirm = { token, password: 'new-password-1' }
  assert.equal((await a.call('POST', '/auth/password-reset/confirm', confirm)).status, 200)
  assert.equal((await a.call('POST', '/auth/password-reset/confirm', confirm)).status, 400)
  assert.equal((await a.call('GET', '/me')).status, 401)
  await login('new-password-1')
})

test('chat rules', async () => {
  const boss = await signup('boss@team.test')
  const g1 = await signup('g1@x.test')
  const g2 = await signup('g2@x.test')
  const create = (who: Client, emails: string[], title?: string) =>
    who.call('POST', '/chat/conversations', { emails, title })

  assert.equal((await create(g1.client, [g2.email])).status, 403)
  assert.equal((await create(g1.client, [boss.email, g2.email], 't')).status, 403)
  assert.equal((await create(boss.client, [g1.email, g2.email])).status, 400)
  const direct = (await create(g1.client, [boss.email])).body.conversation
  assert.equal((await create(boss.client, [g1.email])).body.conversation.id, direct.id)

  const group = (await create(boss.client, [g1.email], 'Group')).body.conversation
  const path = `/chat/conversations/${group.id}`
  const send = (who: Client, body: string, clientId: string, replyTo?: string) =>
    who.call('POST', `${path}/messages`, { body, clientId, replyTo })

  const stream = await listen(g1.client)
  const first = (await send(boss.client, 'card 4111-1111-1111-1111', 'a1')).body.message
  assert.equal(first.body, 'card [card removed]')
  assert.equal((await send(boss.client, 'again', 'a1')).body.message.id, first.id)
  assert.equal((await send(boss.client, 'x'.repeat(1001), 'a2')).status, 400)
  await tick()
  assert.equal(stream.events.length, 1)

  assert.equal((await g1.client.call('POST', `${path}/members`, { email: boss.email })).status, 403)
  assert.equal((await g2.client.call('GET', `${path}/messages`)).status, 404)
  assert.equal((await boss.client.call('POST', `${path}/members`, { email: g2.email })).status, 200)
  const view = async () => (await g2.client.call('GET', `${path}/messages`)).body.messages
  assert.deepEqual(await view(), [])
  await send(g1.client, 'reply', 'b1', first.id)
  assert.equal((await view())[0].replyTo, null)
  assert.equal((await send(g2.client, 'sneaky', 'c1', first.id)).status, 400)
  const mine = (await g1.client.call('GET', `${path}/messages`)).body.messages
  assert.equal(mine[1].replyTo.body, first.body)

  const listed = (await g1.client.call('GET', '/chat/conversations')).body.conversations
  assert.equal(listed[0].id, group.id)
  assert.equal(listed[0].unread, 1)
  await g1.client.call('POST', `${path}/read`, { seq: 2 })
  assert.equal((await g1.client.call('GET', '/chat/conversations')).body.conversations[0].unread, 0)

  assert.equal((await g1.client.call('PATCH', `/chat/messages/${first.id}`, { body: 'no' })).status, 403)
  const edited = await boss.client.call('PATCH', `/chat/messages/${first.id}`, { body: '4111111111111111' })
  assert.equal(edited.body.message.body, '[card removed]')
  await boss.client.call('DELETE', `/chat/messages/${first.id}`)
  const after = (await g1.client.call('GET', `${path}/messages?before=2`)).body.messages
  assert.equal(after[0].body, '')
  assert.ok(after[0].deletedAt)

  await boss.client.call('DELETE', `${path}/members/${g1.id}`)
  const seen = stream.events.length
  await send(boss.client, 'gone', 'a3')
  await tick()
  assert.equal(stream.events.length, seen)
  stream.close()

  const form = await boss.client.call('POST', `${path}/read`, undefined, { 'content-type': 'text/plain' })
  assert.equal(form.status, 415)
  assert.equal((await new Client().call('GET', '/chat/conversations')).status, 401)
})
