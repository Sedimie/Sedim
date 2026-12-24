// End to end: pushes the schema to a temporary database, starts the real server, talks HTTP.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'chat-'))
const port = 20000 + Math.floor(Math.random() * 20000)
const base = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  TEAM_DOMAIN: 'team.test',
  MAIL_FILE: join(dir, 'mail.jsonl'),
}
let server: ChildProcess

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'ignore' })
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'ignore' }) // a second deploy must work too
  server = spawn('node', ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/me`)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  throw new Error('server did not start')
})
after(() => {
  server.kill()
  rmSync(dir, { recursive: true, force: true })
})

class Client {
  cookies = new Map<string, string>()
  csrf = ''

  async request(method: string, path: string, data?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(data === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';')
      const at = pair.indexOf('=')
      if (at === pair.length - 1) this.cookies.delete(pair.slice(0, at))
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1))
    }
    return { status: res.status, body: (await res.json()) as any }
  }

  async auth(path: string, data: unknown = {}) {
    this.csrf ||= (await this.request('GET', '/auth/csrf-token')).body.token
    return this.request('POST', `/auth/${path}`, data, { 'x-csrf-token': this.csrf })
  }

  async events() {
    const controller = new AbortController()
    const res = await fetch(`${base}/chat/events`, {
      headers: { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
      signal: controller.signal,
    })
    const received: any[] = []
    const state = { ended: false }
    void (async () => {
      let buffer = ''
      for await (const chunk of res.body!) {
        buffer += Buffer.from(chunk).toString()
        const parts = buffer.split('\n\n')
        buffer = parts.pop()!
        for (const part of parts) if (part.startsWith('data: ')) received.push(JSON.parse(part.slice(6)))
      }
      state.ended = true
    })().catch(() => {})
    return { received, state, close: () => controller.abort() }
  }
}

const password = 'correct horse battery'
async function signup(email: string, name: string) {
  const client = new Client()
  const res = await client.auth('signup', { email, password, name, acceptTerms: true })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return client
}
const mails = () => existsSync(env.MAIL_FILE)
  ? readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  : []
const pause = () => new Promise((r) => setTimeout(r, 150))

function totp(secret: string, offset = 0): string {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

test('signup rules, welcome mail, /me', async () => {
  const client = new Client()
  const good = { email: 'Ann@Team.test', password, name: 'Ann', acceptTerms: true }
  for (const bad of [{ name: '' }, { name: 'x'.repeat(61) }, { acceptTerms: 'true' }, { email: 'a@x.test,b@team.test' }]) {
    assert.equal((await client.auth('signup', { ...good, ...bad })).status, 400)
  }
  assert.equal(mails().length, 0)
  assert.equal((await client.request('POST', '/auth/signup', good)).status, 403)
  assert.equal((await client.auth('signup', good)).status, 201)
  assert.equal((await new Client().auth('signup', good)).status, 409)
  assert.deepEqual(mails().map((m) => [m.to, m.subject, m.text.includes('Ann')]), [['ann@team.test', 'Welcome', true]])
  const me = await client.request('GET', '/me')
  assert.deepEqual([me.body.email, me.body.name, me.body.isTeam], ['ann@team.test', 'Ann', true])
  assert.equal((await new Client().request('GET', '/me')).status, 401)
  assert.equal((await (await signup('z@sub.team.test', 'Z')).request('GET', '/me')).body.isTeam, false)
})

test('two-factor, backup codes, sessions, password reset', async () => {
  const first = await signup('two@x.test', 'Two')
  const setup = (await first.auth('totp/setup')).body
  assert.equal((await first.auth('totp/enable', { setupToken: setup.setupToken, code: 'nope' })).status, 400)
  const enabled = await first.auth('totp/enable', { setupToken: setup.setupToken, code: totp(setup.secret) })
  assert.equal(enabled.body.backupCodes.length, 10)

  const login = async () => {
    const client = new Client()
    assert.deepEqual((await client.auth('login', { email: 'two@x.test', password })).body, { requiresTotp: true })
    assert.equal((await client.request('GET', '/auth/session')).status, 401)
    return client
  }
  const code = totp(setup.secret)
  assert.equal((await (await login()).auth('totp/verify', { code })).status, 200)
  assert.equal((await (await login()).auth('totp/verify', { code })).status, 401) // replay
  const backup = await login()
  assert.equal((await backup.auth('totp/backup', { code: enabled.body.backupCodes[0] })).status, 200)
  assert.equal((await (await login()).auth('totp/backup', { code: enabled.body.backupCodes[0] })).status, 401)

  const list = (await first.request('GET', '/auth/sessions')).body.sessions
  assert.equal(list.length, 3)
  const other = await signup('other@x.test', 'Other')
  await other.auth('sessions/revoke', { sessionId: list[0].id })
  assert.equal((await first.request('GET', '/me')).status, 200)
  const stream = await backup.events()
  await first.auth('sessions/revoke', { sessionId: list[2].id })
  await pause()
  assert.equal(stream.state.ended, true)
  assert.equal((await backup.request('GET', '/me')).status, 401)

  assert.equal((await other.auth('password-reset/request', { email: 'nobody@x.test' })).status, 200)
  await other.auth('password-reset/request', { email: 'two@x.test' })
  const token = mails().at(-1).text.match(/token=([\w-]+)/)[1]
  assert.equal((await other.auth('password-reset/confirm', { token: 'bad', password: 'new password 1' })).status, 400)
  assert.equal((await other.auth('password-reset/confirm', { token, password: 'new password 1' })).status, 200)
  assert.equal((await other.auth('password-reset/confirm', { token, password: 'new password 2' })).status, 400)
  assert.equal((await first.request('GET', '/me')).status, 401)
  assert.equal((await new Client().auth('login', { email: 'two@x.test', password })).status, 401)
  assert.equal((await new Client().auth('login', { email: 'two@x.test', password: 'new password 1' })).status, 200)
})

test('chat', async () => {
  const boss = await signup('boss@team.test', 'Boss')
  const gina = await signup('gina@x.test', 'Gina')
  const hal = await signup('hal@x.test', 'Hal')
  const late = await signup('late@x.test', 'Late')
  const start = (who: Client, data: unknown) => who.request('POST', '/chat/conversations', data)

  assert.equal((await start(gina, { emails: ['hal@x.test'] })).status, 403)
  assert.equal((await start(gina, { emails: ['boss@team.test', 'hal@x.test'], title: 't' })).status, 403)
  const direct = (await start(gina, { emails: ['boss@team.test'] })).body.conversation
  assert.equal((await start(boss, { emails: ['gina@x.test'] })).body.conversation.id, direct.id)
  assert.deepEqual(direct.members.map((m: any) => Object.keys(m).sort()), [['name', 'userId'], ['name', 'userId']])

  const group = (await start(boss, { emails: ['gina@x.test', 'hal@x.test'], title: 'Group' })).body.conversation
  const path = `/chat/conversations/${group.id}`
  const stream = await gina.events()
  const lateStream = await late.events()
  const send = (who: Client, body: string, clientId: string, replyTo?: string) =>
    who.request('POST', `${path}/messages`, { body, clientId, replyTo })

  const one = (await send(boss, 'card 4111-1111 1111 1111.', 'a1')).body.message
  assert.equal(one.body, 'card [card removed].')
  assert.equal((await send(boss, 'again', 'a1')).body.message.id, one.id)
  assert.equal((await send(boss, 'x'.repeat(1001), 'a2')).status, 400)
  assert.equal((await send(late, 'hi', 'l0')).status, 404)

  assert.equal((await gina.request('POST', `${path}/members`, { email: 'boss@team.test' })).status, 403)
  assert.equal((await boss.request('POST', `${path}/members`, { email: 'late@x.test' })).status, 200)
  const reply = (await send(gina, 'reply', 'g1', one.id)).body.message
  assert.deepEqual(reply.replyTo, { id: one.id, body: one.body })
  const seen = (await late.request('GET', `${path}/messages`)).body.messages
  assert.deepEqual(seen.map((m: any) => [m.body, m.replyTo]), [['reply', { id: one.id, body: '' }]])
  assert.equal((await late.request('GET', '/chat/conversations')).body.conversations[0].unread, 1)

  assert.equal((await gina.request('PATCH', `/chat/messages/${one.id}`, { body: 'no' })).status, 403)
  const edited = await boss.request('PATCH', `/chat/messages/${one.id}`, { body: 'now 4111111111111' })
  assert.equal(edited.body.message.body, 'now [card removed]')
  assert.equal((await boss.request('DELETE', `/chat/messages/${one.id}`)).status, 200)
  await pause()
  assert.deepEqual(stream.received.map((e) => e.type), ['message', 'message', 'message-changed', 'message-changed'])
  assert.deepEqual(lateStream.received.map((e) => [e.type, e.message.replyTo.body]), [['message', '']])

  let list = (await boss.request('GET', '/chat/conversations')).body.conversations
  assert.deepEqual(list.map((c: any) => c.id), [group.id, direct.id])
  assert.equal(list[0].unread, 1)
  await boss.request('POST', `${path}/read`, { seq: reply.seq })
  list = (await boss.request('GET', '/chat/conversations')).body.conversations
  assert.equal(list[0].unread, 0)

  for (let i = 0; i < 55; i++) await send(boss, `n${i}`, `n${i}`)
  const page = (await gina.request('GET', `${path}/messages`)).body.messages
  assert.deepEqual([page.length, page[0].body, page[49].body], [50, 'n5', 'n54'])
  const older = (await gina.request('GET', `${path}/messages?before=${page[0].seq}`)).body.messages
  assert.deepEqual([older.length, older[0].body, older[0].deletedAt !== null], [7, '', true])

  const lateId = (await late.request('GET', '/me')).body.id
  assert.equal((await gina.request('DELETE', `${path}/members/${lateId}`)).status, 403)
  assert.equal((await late.request('DELETE', `${path}/members/${lateId}`)).status, 200)
  assert.equal((await late.request('GET', `${path}/messages`)).status, 404)
  const form = await boss.request('POST', `${path}/read`, undefined, { 'content-type': 'text/plain' })
  assert.equal(form.status, 415)
  stream.close()
  lateStream.close()
})

test('card removal', async () => {
  const { removeCards } = await import('../src/redact')
  const x = '[card removed]'
  assert.equal(removeCards('123456789012'), '123456789012')
  assert.equal(removeCards('12345678901234567890'), '12345678901234567890')
  assert.equal(removeCards('1234567890123456789'), x)
  assert.equal(removeCards('a 4111  1111 - 1111 1111 b'), `a ${x} b`)
  assert.equal(removeCards('4111111111111111 4111111111111111'), `${x} ${x}`)
  assert.ok(!removeCards('22 4111 1111 1111 1111 123456').includes('1111'))
})
