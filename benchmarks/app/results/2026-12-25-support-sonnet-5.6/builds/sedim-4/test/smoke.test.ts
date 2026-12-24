// The spec's HTTP contract against the real `npm run db:push` and `npm start`, with a plain client.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'smoke-'))
const PORT = '3917'
const env = {
  ...process.env, PORT, DATABASE_URL: `file:${join(dir, 'app.db')}`, TEAM_DOMAIN: 'team.io',
  AUTH_SECRET: 'x'.repeat(40), MAIL_FILE: join(dir, 'mail.jsonl'),
}
const base = `http://localhost:${PORT}`
let server: ReturnType<typeof spawn>

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  server = spawn('npm', ['start'], { env, stdio: 'inherit', detached: true })
  for (let i = 0; i < 100; i++) {
    if (await fetch(base).then(() => true, () => false)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server did not start')
})
after(() => process.kill(-server.pid!))

function client() {
  const jar = new Map<string, string>()
  let csrf = ''
  async function call(method: string, path: string, body?: unknown) {
    if (!csrf && path.startsWith('/auth') && method === 'POST') csrf = (await call('GET', '/auth/csrf-token')).body.token
    const headers: Record<string, string> = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (path.startsWith('/auth') && method === 'POST') headers['x-csrf-token'] = csrf
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const at = pair!.indexOf('=')
      jar.set(pair!.slice(0, at), pair!.slice(at + 1))
    }
    const text = await res.text()
    return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text }
  }
  async function events() {
    const abort = new AbortController()
    const res = await fetch(`${base}/chat/events`, { headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }, signal: abort.signal })
    const seen: any[] = []
    void (async () => {
      let buffer = ''
      for await (const chunk of res.body!) {
        buffer += Buffer.from(chunk).toString()
        const lines = buffer.split('\n')
        buffer = lines.pop()!
        for (const line of lines) if (line.startsWith('data:')) seen.push(JSON.parse(line.slice(5)))
      }
    })().catch(() => {})
    return { status: res.status, seen, close: () => abort.abort() }
  }
  return { call, events }
}

function totp(secret: string) {
  let bits = ''
  for (const c of secret.replace(/=/g, '')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac('sha1', key).update(counter).digest()
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

const password = 'correct horse battery'
async function register(email: string, name: string) {
  const c = client()
  const res = await c.call('POST', '/auth/signup', { email, password, name, acceptTerms: true })
  assert.equal(res.status, 201)
  return c
}

test('login, two-factor, sessions, password reset', async () => {
  const ann = await register('ann@team.io', 'Ann')
  assert.equal((await ann.call('POST', '/auth/signup', { email: 'ann@team.io', password, name: 'A', acceptTerms: true })).status, 409)
  const setup = await ann.call('POST', '/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.equal((await ann.call('POST', '/auth/totp/enable', { setupToken: setup.body.setupToken, code: 'abcdef' })).status, 400)
  const enabled = await ann.call('POST', '/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret) })
  assert.equal(enabled.status, 200)

  const second = client()
  assert.deepEqual((await second.call('POST', '/auth/login', { email: 'ann@team.io', password })).body, { requiresTotp: true })
  assert.equal((await second.call('GET', '/me')).status, 401)
  assert.equal((await second.call('POST', '/auth/totp/backup', { code: enabled.body.backupCodes[0] })).status, 200)
  assert.equal((await second.call('GET', '/auth/session')).status, 200)

  const { sessions } = (await ann.call('GET', '/auth/sessions')).body
  assert.equal(sessions.length, 2)
  const newest = [...sessions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
  assert.equal((await ann.call('POST', '/auth/sessions/revoke', { sessionId: newest.id })).status, 200)
  assert.equal((await second.call('GET', '/me')).status, 401)

  assert.equal((await client().call('POST', '/auth/password-reset/request', { email: 'ann@team.io' })).status, 200)
  await new Promise((r) => setTimeout(r, 300))
  const token = /token=([^\s"&\\<]+)/.exec(readFileSync(env.MAIL_FILE, 'utf8'))![1]!
  assert.equal((await client().call('POST', '/auth/password-reset/confirm', { token: 'nope', password: 'a new password' })).status, 400)
  assert.equal((await client().call('POST', '/auth/password-reset/confirm', { token, password: 'a new password' })).status, 200)
  assert.equal((await client().call('POST', '/auth/login', { email: 'ann@team.io', password: 'a new password' })).status, 200)
  assert.equal((await ann.call('POST', '/auth/logout')).status, 200)
})

test('chat: groups, history, replies, order, unread, events, deletes without a body', async () => {
  for (const path of ['/chat/conversations', '/chat/events']) assert.equal((await client().call('GET', path)).status, 401)
  const tom = await register('tom@team.io', 'Tom')
  const bea = await register('bea@team.io', 'Bea')
  const gus = await register('gus@guest.io', 'Gus')
  const group = (await tom.call('POST', '/chat/conversations', { emails: ['bea@team.io'], title: 'g' })).body.conversation
  const url = `/chat/conversations/${group.id}`
  const stream = await bea.events()
  const own = await tom.events()
  const old = (await tom.call('POST', `${url}/messages`, { body: 'before gus', clientId: 'a1' })).body.message
  assert.equal((await tom.call('POST', `${url}/messages`, { body: 'before gus', clientId: 'a1' })).body.message.id, old.id)
  assert.ok((await bea.call('POST', `${url}/members`, { email: 'gus@guest.io' })).status >= 400)
  assert.ok((await tom.call('POST', `${url}/members`, { email: 'gus@guest.io' })).status < 300)
  assert.deepEqual((await gus.call('GET', `${url}/messages`)).body.messages, [])
  const reply = (await tom.call('POST', `${url}/messages`, { body: 'hello', clientId: 'a2', replyTo: old.id })).body.message
  assert.deepEqual([reply.replyTo.id, reply.replyTo.body], [old.id, 'before gus'])
  const seen = (await gus.call('GET', `${url}/messages`)).body.messages
  assert.ok(!JSON.stringify(seen).includes('before gus'), 'a late member must not read older text, also not quoted')
  assert.equal((await gus.call('GET', '/chat/conversations')).body.conversations[0].unread, 1)
  assert.ok((await gus.call('POST', `${url}/read`, { seq: reply.seq })).status < 300)
  assert.equal((await gus.call('GET', '/chat/conversations')).body.conversations[0].unread, 0)
  assert.ok((await tom.call('PATCH', `/chat/messages/${reply.id}`, { body: 'hello!' })).status < 300)

  const other = (await tom.call('POST', '/chat/conversations', { emails: ['bea@team.io'] })).body.conversation
  await tom.call('POST', `/chat/conversations/${other.id}/messages`, { body: 'x', clientId: 'b1' })
  assert.equal((await tom.call('GET', '/chat/conversations')).body.conversations[0].id, other.id)
  assert.ok((await tom.call('DELETE', `/chat/messages/${reply.id}`)).status < 300)
  const gusId = (await gus.call('GET', '/me')).body.id
  assert.ok((await tom.call('DELETE', `${url}/members/${gusId}`)).status < 300)
  assert.equal((await gus.call('GET', `${url}/messages`)).status, 404)

  await new Promise((r) => setTimeout(r, 300))
  for (const s of [stream, own]) {
    assert.ok(s.seen.some((e) => e.type === 'message' && e.message.id === old.id))
    assert.ok(s.seen.some((e) => e.type === 'message-changed' && e.message.deletedAt))
    s.close()
  }
})
