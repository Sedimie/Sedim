// End-to-end test: starts the real server on a fresh database. Run with `npm test`.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { redactCards } from '../src/redact'

const dir = mkdtempSync(join(tmpdir(), 'e2e-'))
const port = 4000 + (process.pid % 1000)
const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  TEAM_DOMAIN: 'team.test',
  MAIL_FILE: join(dir, 'mail.jsonl'),
}
const base = `http://localhost:${port}`

class Client {
  cookies = new Map<string, string>()
  csrf = ''
  async call(method: string, path: string, body?: object, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(path.startsWith('/auth') ? { 'x-csrf-token': this.csrf } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';')
      const at = pair!.indexOf('=')
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1))
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  async ok(method: string, path: string, body?: object) {
    const res = await this.call(method, path, body)
    assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`)
    return res.body
  }
  async prepare() {
    this.csrf = (await this.ok('GET', '/auth/csrf-token')).token
    return this
  }
  async events() {
    const abort = new AbortController()
    const res = await fetch(`${base}/chat/events`, {
      headers: { cookie: `sid=${this.cookies.get('sid')}` },
      signal: abort.signal,
    })
    assert.equal(res.status, 200)
    const seen: any[] = []
    const state = { ended: false }
    void (async () => {
      let buffer = ''
      for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const parts = buffer.split('\n\n')
        buffer = parts.pop()!
        for (const part of parts) if (part.startsWith('data: ')) seen.push(JSON.parse(part.slice(6)))
      }
      state.ended = true
    })().catch(() => {})
    return { seen, state, close: () => abort.abort() }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const mails = () => readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))

async function signup(email: string, name: string) {
  const client = await new Client().prepare()
  await client.ok('POST', '/auth/signup', { email, password: 'password123', name, acceptTerms: true })
  return client
}

function totp(secret: string, offset = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset))
  const mac = createHmac('sha1', Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))).update(counter).digest()
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

async function run() {
  // Card removal.
  for (const [input, output] of [
    ['pay 4111111111111111 now', 'pay [card removed] now'],
    ['4111 1111-1111 1111', '[card removed]'],
    ['4111  1111 - 1111 1111.', '[card removed].'],
    ['1234567890123', '[card removed]'],
    ['123456789012', '123456789012'],
    ['12345678901234567890', '12345678901234567890'],
  ]) assert.equal(redactCards(input!), output)
  assert.ok(!redactCards('4111 1111 1111 1111 12 25').includes('1111'))
  assert.ok(!redactCards('123456789 4111 1111 1111 1111').includes('1111'))

  // Signup.
  const bad = await new Client().prepare()
  const valid = { email: 'x@guest.test', password: 'password123', name: 'X', acceptTerms: true }
  for (const change of [{ name: '' }, { name: 'a'.repeat(61) }, { acceptTerms: 'true' }, { email: 'a@b@team.test' }]) {
    assert.equal((await bad.call('POST', '/auth/signup', { ...valid, ...change })).status, 400)
  }
  assert.equal((await bad.call('POST', '/auth/signup', valid, { 'x-csrf-token': 'no' })).status, 403)

  const ann = await signup('ann@team.test', 'Ann')
  const bob = await signup('bob@team.test', 'Bob')
  const gil = await signup('gil@guest.test', 'Gil')
  const gus = await signup('gus@guest.test', 'Gus')
  assert.equal(mails().filter((m) => m.to === 'ann@team.test').length, 1)
  assert.equal(mails()[0].subject, 'Welcome')
  assert.match(mails()[0].text, /Ann/)
  assert.equal((await bad.call('POST', '/auth/signup', { ...valid, email: 'ANN@team.test' })).status, 409)
  assert.equal((await ann.ok('GET', '/me')).isTeam, true)
  assert.equal((await gil.ok('GET', '/me')).isTeam, false)
  assert.equal((await new Client().call('GET', '/me')).status, 401)
  assert.equal((await new Client().call('GET', '/chat/conversations')).status, 401)

  // Who may talk to whom.
  assert.equal((await gil.call('POST', '/chat/conversations', { emails: ['gus@guest.test'] })).status, 403)
  assert.equal((await gil.call('POST', '/chat/conversations', { emails: ['nobody@guest.test'] })).status, 403)
  const dm = (await gil.ok('POST', '/chat/conversations', { emails: ['ann@team.test'] })).conversation
  assert.equal((await ann.ok('POST', '/chat/conversations', { emails: ['gil@guest.test'] })).conversation.id, dm.id)
  assert.equal((await ann.call('POST', '/chat/conversations', { emails: ['bob@team.test', 'gil@guest.test'] })).status, 400)
  const group = (await ann.ok('POST', '/chat/conversations', { emails: ['gil@guest.test'], title: 'Team' })).conversation
  const at = `/chat/conversations/${group.id}`
  assert.deepEqual(Object.keys(group.members[0]).sort(), ['name', 'userId'])

  // Messages, events, retries.
  const gilEvents = await gil.events()
  const first = (await ann.ok('POST', `${at}/messages`, { body: 'card 4111 1111 1111 1111', clientId: 'a1' })).message
  assert.equal(first.body, 'card [card removed]')
  assert.equal(first.seq, 1)
  const again = (await ann.ok('POST', `${at}/messages`, { body: 'card 4111 1111 1111 1111', clientId: 'a1' })).message
  assert.equal(again.id, first.id)
  const parallel = await Promise.all(
    Array.from({ length: 10 }, () => ann.ok('POST', `${at}/messages`, { body: 'same', clientId: 'p1' })))
  assert.equal(new Set(parallel.map((r) => r.message.id)).size, 1)
  assert.equal((await gil.ok('GET', '/chat/conversations')).conversations[0].unread, 2)
  await gil.ok('POST', `${at}/read`, { seq: 2 })
  assert.equal((await gil.ok('GET', '/chat/conversations')).conversations[0].unread, 0)
  await sleep(100)
  assert.equal(gilEvents.seen.length, 2)

  // A later member sees nothing older, not even through a quote.
  await ann.ok('POST', `${at}/members`, { email: 'bob@team.test' })
  assert.equal((await gil.call('POST', `${at}/members`, { email: 'bob@team.test' })).status, 403)
  assert.equal((await bob.ok('GET', `${at}/messages`)).messages.length, 0)
  const bobEvents = await bob.events()
  const reply = (await ann.ok('POST', `${at}/messages`, { body: 'see', clientId: 'a2', replyTo: first.id })).message
  assert.equal(reply.replyTo.body, 'card [card removed]')
  assert.equal((await bob.ok('GET', `${at}/messages`)).messages[0].replyTo.body, '')
  await sleep(100)
  assert.equal(bobEvents.seen[0].message.replyTo.body, '')

  // Editing and deleting.
  assert.equal((await gil.call('PATCH', `/chat/messages/${first.id}`, { body: 'no' })).status, 403)
  assert.equal((await bob.call('PATCH', `/chat/messages/${first.id}`, { body: 'no' })).status, 404)
  const edited = (await ann.ok('PATCH', `/chat/messages/${first.id}`, { body: '5500-0000-0000-0004' })).message
  assert.equal(edited.body, '[card removed]')
  await ann.ok('DELETE', `/chat/messages/${first.id}`)
  const listed = (await gil.ok('GET', `${at}/messages`)).messages
  assert.equal(listed[0].body, '')
  assert.ok(listed[0].deletedAt)
  await sleep(100)
  assert.equal(gilEvents.seen.filter((e) => e.type === 'message-changed').length, 2)
  assert.equal(bobEvents.seen.filter((e) => e.type === 'message-changed').length, 0)

  // Paging.
  for (let i = 0; i < 55; i++) await ann.ok('POST', `${at}/messages`, { body: `n${i}`, clientId: `n${i}` })
  const newest = (await ann.ok('GET', `${at}/messages`)).messages
  assert.equal(newest.length, 50)
  assert.ok(newest[0].seq < newest[49].seq)
  assert.equal((await ann.ok('GET', `${at}/messages?before=${newest[0].seq}`)).messages.at(-1).seq, newest[0].seq - 1)

  // Removal, leaving, ownership.
  const bobId = (await bob.ok('GET', '/me')).id
  const gilId = (await gil.ok('GET', '/me')).id
  const annId = (await ann.ok('GET', '/me')).id
  await ann.ok('DELETE', `${at}/members/${bobId}`)
  assert.equal((await bob.call('GET', `${at}/messages`)).status, 404)
  await ann.ok('DELETE', `${at}/members/${annId}`)
  assert.equal((await gil.call('POST', `${at}/members`, { email: 'gus@guest.test' })).status, 403)
  await gil.ok('POST', `${at}/members`, { email: 'bob@team.test' })
  await gil.ok('DELETE', `${at}/members/${gilId}`)
  gilEvents.close()
  bobEvents.close()

  // Sessions.
  const second = await new Client().prepare()
  await second.ok('POST', '/auth/login', { email: 'gus@guest.test', password: 'password123' })
  const stream = await second.events()
  const { sessions } = await gus.ok('GET', '/auth/sessions')
  assert.equal(sessions.length, 2)
  assert.equal((await ann.call('POST', '/auth/sessions/revoke', { sessionId: sessions[0].id })).status, 404)
  await gus.ok('POST', '/auth/sessions/revoke', { sessionId: sessions[0].id })
  await sleep(100)
  assert.equal((await second.call('GET', '/auth/session')).status, 401)
  assert.equal(stream.state.ended, true)
  await gus.ok('POST', '/auth/logout')
  assert.equal((await gus.call('GET', '/auth/session')).status, 401)

  // Two-factor.
  const { secret, setupToken } = await bob.ok('POST', '/auth/totp/setup')
  assert.equal((await bob.call('POST', '/auth/totp/enable', { setupToken, code: 'abc' })).status, 400)
  const { backupCodes } = await bob.ok('POST', '/auth/totp/enable', { setupToken, code: totp(secret) })
  const login = { email: 'bob@team.test', password: 'password123' }
  const two = await new Client().prepare()
  assert.deepEqual(await two.ok('POST', '/auth/login', login), { requiresTotp: true })
  assert.equal((await two.call('GET', '/me')).status, 401)
  const code = totp(secret)
  await two.ok('POST', '/auth/totp/verify', { code })
  await two.ok('GET', '/me')
  const three = await new Client().prepare()
  await three.ok('POST', '/auth/login', login)
  assert.equal((await three.call('POST', '/auth/totp/verify', { code })).status, 401)
  await three.ok('POST', '/auth/totp/backup', { code: backupCodes[0] })
  await three.ok('POST', '/auth/login', login)
  assert.equal((await three.call('POST', '/auth/totp/backup', { code: backupCodes[0] })).status, 401)

  // Password reset.
  await bob.ok('POST', '/auth/password-reset/request', { email: 'bob@team.test' })
  await bob.ok('POST', '/auth/password-reset/request', { email: 'nobody@team.test' })
  const token = /token=([\w-]+)/.exec(mails().at(-1).text)![1]
  const reset = await new Client().prepare()
  assert.equal((await reset.call('POST', '/auth/password-reset/confirm', { token: 'bad', password: 'newpassword1' })).status, 400)
  await reset.ok('POST', '/auth/password-reset/confirm', { token, password: 'newpassword1' })
  assert.equal((await reset.call('POST', '/auth/password-reset/confirm', { token, password: 'newpassword2' })).status, 400)
  assert.equal((await two.call('GET', '/me')).status, 401)
  assert.equal((await reset.call('POST', '/auth/login', login)).status, 401)
  assert.deepEqual(await reset.ok('POST', '/auth/login', { ...login, password: 'newpassword1' }), { requiresTotp: true })

  // Malformed JSON, and login rate limit.
  const broken = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
  assert.equal(broken.status, 400)
  let status = 0
  for (let i = 0; i < 11; i++) status = (await reset.call('POST', '/auth/login', { email: 'ann@team.test', password: 'wrong-password' })).status
  assert.equal(status, 429)
}

execFileSync('npm', ['run', 'db:push'], { env, stdio: 'inherit' })
const server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: 'inherit' })
try {
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/me`).catch(() => null)) break
    assert.ok(i < 100 && server.exitCode === null, 'server did not start')
    await sleep(100)
  }
  await run()
  console.log('All tests passed')
} finally {
  server.kill()
  rmSync(dir, { recursive: true, force: true })
}
