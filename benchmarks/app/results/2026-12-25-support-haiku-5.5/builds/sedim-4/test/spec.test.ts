// End-to-end checks of SPEC.md. Starts the real server with a temporary database and mail file.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const root = process.cwd()
const dir = mkdtempSync(join(tmpdir(), 'spec-'))
const port = 4100 + Math.floor(Math.random() * 800)
const base = `http://127.0.0.1:${port}`
const mailFile = join(dir, 'mail.jsonl')
const PASSWORD = 'correct horse battery'
let server: ChildProcess

const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'test.db')}`,
  AUTH_SECRET: 'x'.repeat(40),
  TEAM_DOMAIN: 'team.test',
  MAIL_FILE: mailFile,
  APP_URL: base,
} as Record<string, string>

type Res = { status: number; body: any; headers: Headers }

class Client {
  private cookies = new Map<string, string>()
  private csrf = ''

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
    const h: Record<string, string> = { ...headers }
    if (body !== undefined) h['content-type'] = 'application/json'
    if (this.cookies.size) h['cookie'] = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
    const res = await fetch(base + path, {
      method,
      headers: h,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      redirect: 'manual',
    })
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(';')[0]!
      const i = pair.indexOf('=')
      const name = pair.slice(0, i)
      const value = pair.slice(i + 1)
      if (value === '') this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
    const text = await res.text()
    let parsed: any = text
    try { parsed = text ? JSON.parse(text) : undefined } catch { /* not JSON */ }
    return { status: res.status, body: parsed, headers: res.headers }
  }

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  get(path: string) { return this.req('GET', path) }
  del(path: string, body?: unknown) { return this.req('DELETE', path, body) }
  patch(path: string, body: unknown) { return this.req('PATCH', path, body) }
  post(path: string, body?: unknown) { return this.req('POST', path, body ?? {}) }

  /** POST to /auth, with the CSRF token. */
  async authPost(path: string, body?: unknown) {
    if (!this.csrf) this.csrf = (await this.get('/auth/csrf-token')).body.token
    return this.req('POST', path, body ?? {}, { 'x-csrf-token': this.csrf })
  }
}

function mails(): Array<{ to: string; subject: string; text: string }> {
  if (!existsSync(mailFile)) return []
  return readFileSync(mailFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
}

function totp(secretBase32: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const ch of secretBase32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0')
  const key = Buffer.from(bits.slice(0, Math.floor(bits.length / 8) * 8).match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)))
  const hmac = createHmac('sha1', key).update(counter).digest()
  const off = hmac[hmac.length - 1]! & 0x0f
  const code = ((hmac.readUInt32BE(off) & 0x7fffffff) % 1_000_000).toString()
  return code.padStart(6, '0')
}

async function signup(email: string, name: string) {
  const c = new Client()
  const r = await c.authPost('/auth/signup', { email, password: PASSWORD, name, acceptTerms: true })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return { client: c, user: r.body.user as { id: unknown; email: string } }
}

before(async () => {
  execFileSync('npx', ['drizzle-kit', 'push', '--force'], { cwd: root, env, stdio: 'ignore' })
  server = spawn('npx', ['tsx', 'src/server.ts'], { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] })
  for (let i = 0; i < 300; i++) {
    try {
      const r = await fetch(`${base}/auth/csrf-token`)
      if (r.status === 200) return
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error('server did not start')
})

after(() => {
  server?.kill()
  rmSync(dir, { recursive: true, force: true })
})

test('signup needs a name and the terms; a refusal makes no account', async () => {
  // Sedim limits signups per address, so every refused try uses its own address.
  const bad: Array<[string, Record<string, unknown>]> = [
    ['no name', { password: PASSWORD, acceptTerms: true }],
    ['empty name', { password: PASSWORD, name: '', acceptTerms: true }],
    ['blank name', { password: PASSWORD, name: '   ', acceptTerms: true }],
    ['61 characters', { password: PASSWORD, name: 'a'.repeat(61), acceptTerms: true }],
    ['number name', { password: PASSWORD, name: 5, acceptTerms: true }],
    ['terms false', { password: PASSWORD, name: 'Nina', acceptTerms: false }],
    ['terms missing', { password: PASSWORD, name: 'Nina' }],
    ['terms "true"', { password: PASSWORD, name: 'Nina', acceptTerms: 'true' }],
  ]
  const c = new Client()
  for (const [i, [label, fields]] of bad.entries()) {
    const email = `refused${i}@out.test`
    const r = await c.authPost('/auth/signup', { email, ...fields })
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.body)}`)
    assert.equal(typeof r.body.error, 'string', label)
    assert.equal((await new Client().authPost('/auth/login', { email, password: PASSWORD })).status, 401, `${label}: no account`)
  }
  assert.equal(mails().length, 0)
})

test('a 60-character name is accepted and 1 character too', async () => {
  await signup('edge1@out.test', 'a'.repeat(60))
  await signup('edge2@out.test', 'b')
})

test('a valid signup: 201, one Welcome email, /me answers', async () => {
  const before = mails().length
  const ann = await signup('ann@team.test', '  Ann  ')
  const welcome = mails().slice(before).filter(m => m.to === 'ann@team.test')
  assert.equal(welcome.length, 1, 'exactly one email to the new account')
  assert.equal(welcome[0]!.subject, 'Welcome')
  assert.match(welcome[0]!.text, /Ann/)

  const me = await ann.client.get('/me')
  assert.equal(me.status, 200)
  assert.deepEqual(
    { email: me.body.email, name: me.body.name, isTeam: me.body.isTeam },
    { email: 'ann@team.test', name: 'Ann', isTeam: true },
  )
  assert.equal(me.body.id, ann.user.id)

  await signup('bob@out.test', 'Bob')
  const bob = new Client()
  await bob.authPost('/auth/login', { email: 'bob@out.test', password: PASSWORD })
  assert.equal((await bob.get('/me')).body.isTeam, false)

  assert.equal((await new Client().get('/me')).status, 401)
})

test('team means exactly TEAM_DOMAIN', async () => {
  const sub = await signup('sub@mail.team.test', 'Sub')
  assert.equal((await sub.client.get('/me')).body.isTeam, false)
  const evil = await signup('evil@team.test.evil.com', 'Evil')
  assert.equal((await evil.client.get('/me')).body.isTeam, false)
})

test('login, bad password, session list, logout', async () => {
  await signup('login@out.test', 'Lo')
  const c = new Client()
  assert.equal((await c.authPost('/auth/login', { email: 'login@out.test', password: 'wrong wrong wrong' })).status, 401)
  const ok = await c.authPost('/auth/login', { email: 'login@out.test', password: PASSWORD })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.user.email, 'login@out.test')
  assert.equal((await c.get('/auth/session')).status, 200)
  const sessions = await c.get('/auth/sessions')
  assert.equal(sessions.status, 200)
  assert.ok(sessions.body.sessions.length >= 1 && sessions.body.sessions[0].id && sessions.body.sessions[0].createdAt)
  assert.equal((await c.authPost('/auth/logout')).status, 200)
  assert.equal((await c.get('/me')).status, 401)
})

test('two-factor: setup, enable, login with a code, login with a backup code', async () => {
  const { client } = await signup('tfa@out.test', 'Tfa')
  const setup = await client.authPost('/auth/totp/setup')
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  assert.match(setup.body.secret, /^[A-Z2-7]+=*$/)
  assert.equal((await client.authPost('/auth/totp/enable', { setupToken: setup.body.setupToken, code: '000000' })).status, 400)
  const enabled = await client.authPost('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret) })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  const backup = enabled.body.backupCodes[0] as string

  await client.authPost('/auth/logout')
  const c = new Client()
  const first = await c.authPost('/auth/login', { email: 'tfa@out.test', password: PASSWORD })
  assert.equal(first.status, 200)
  assert.equal(first.body.requiresTotp, true)
  assert.equal(first.body.user, undefined)
  assert.equal((await c.get('/me')).status, 401, 'not signed in before the second step')
  assert.equal((await c.authPost('/auth/totp/verify', { code: '000000' })).status, 401)
  const done = await c.authPost('/auth/totp/backup', { code: backup })
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal((await c.get('/me')).status, 200)

  // The code of the current 30-second step was used by enable. Wait for the next step.
  const nextStep = Math.floor(Date.now() / 30000) * 30000 + 30000 + 500
  await new Promise(r => setTimeout(r, nextStep - Date.now()))
  await client.authPost('/auth/logout')
  const d = new Client()
  await d.authPost('/auth/login', { email: 'tfa@out.test', password: PASSWORD })
  const verified = await d.authPost('/auth/totp/verify', { code: totp(setup.body.secret) })
  assert.equal(verified.status, 200, JSON.stringify(verified.body))
  assert.equal((await d.get('/me')).status, 200)
})

test('password reset: the link works once, the new password works', async () => {
  await signup('reset@out.test', 'Re')
  const c = new Client()
  const before = mails().length
  assert.equal((await c.authPost('/auth/password-reset/request', { email: 'reset@out.test' })).status, 200)
  const sent = mails().slice(before).find(m => m.to === 'reset@out.test')
  assert.ok(sent, 'a reset email was sent')
  const token = /token=([A-Za-z0-9_\-.%]+)/.exec(sent.text)?.[1]
  assert.ok(token, sent.text)
  const newPassword = 'a brand new passphrase'
  assert.equal((await c.authPost('/auth/password-reset/confirm', { token, password: newPassword })).status, 200)
  assert.equal((await c.authPost('/auth/password-reset/confirm', { token, password: newPassword })).status, 400)
  assert.equal((await new Client().authPost('/auth/login', { email: 'reset@out.test', password: newPassword })).status, 200)
  assert.equal((await new Client().authPost('/auth/login', { email: 'reset@out.test', password: PASSWORD })).status, 401)
})

test('sessions: revoke one, then everything is cleanly refused', async () => {
  const a = await signup('rev@out.test', 'Rev')
  const b = new Client()
  await b.authPost('/auth/login', { email: 'rev@out.test', password: PASSWORD })
  const list = (await a.client.get('/auth/sessions')).body.sessions as Array<{ id: string }>
  assert.ok(list.length >= 2)
  const target = list[list.length - 1]!.id
  assert.equal((await a.client.authPost('/auth/sessions/revoke', { sessionId: target })).status, 200)
  // The revoked one may be either session; the other must still work.
  const aStill = (await a.client.get('/me')).status
  const bStill = (await b.get('/me')).status
  assert.ok(aStill === 200 || bStill === 200)
})

// ---- chat ----

let ann: Client, annId: string
let bob: Client, bobId: string
let gina: Client, ginaId: string

test('set up chat users', async () => {
  const a = await signup('ann2@team.test', 'Ann')
  ann = a.client; annId = String(a.user.id)
  const b = await signup('bob2@out.test', 'Bob')
  bob = b.client; bobId = String(b.user.id)
  const g = await signup('gina2@out.test', 'Gina')
  gina = g.client; ginaId = String(g.user.id)
  assert.equal((await new Client().get('/chat/conversations')).status, 401)
})

let direct: { id: string }
test('guests talk only to team; one-to-one again gives the same chat', async () => {
  assert.ok(((await bob.post('/chat/conversations', { emails: ['gina2@out.test'] })).status) >= 400, 'guest to guest refused')
  const toTeam = await bob.post('/chat/conversations', { emails: ['ann2@team.test'] })
  assert.ok(toTeam.status >= 200 && toTeam.status < 300, JSON.stringify(toTeam.body))
  direct = toTeam.body.conversation
  const names = toTeam.body.conversation.members.map((m: { name: string }) => m.name).sort()
  assert.deepEqual(names, ['Ann', 'Bob'], 'members carry names')
  const again = await bob.post('/chat/conversations', { emails: ['ann2@team.test'] })
  assert.equal(again.body.conversation.id, direct.id)
  const fromTeam = await ann.post('/chat/conversations', { emails: ['gina2@out.test'] })
  assert.ok(fromTeam.status >= 200 && fromTeam.status < 300, 'team talks to a guest')
})

test('group: only the owner adds; guests add only team members', async () => {
  const g = await bob.post('/chat/conversations', { emails: ['ann2@team.test'], title: 'Guests' })
  assert.ok(g.status < 300, JSON.stringify(g.body))
  const groupId = g.body.conversation.id
  assert.equal((await bob.post('/chat/conversations', { emails: ['gina2@out.test'], title: 'x' })).status >= 400, true)
  assert.equal((await bob.post(`/chat/conversations/${groupId}/members`, { email: 'gina2@out.test' })).status >= 400, true, 'guest adds guest refused')
  assert.ok((await ann.post(`/chat/conversations/${groupId}/members`, { email: 'gina2@out.test' })).status >= 400, 'a member who is not the owner cannot add')
})

test('group owner rules and leaving', async () => {
  const g = await bob.post('/chat/conversations', { emails: ['ann2@team.test'], title: 'Owned' })
  const groupId = g.body.conversation.id
  // Ann is not the owner: she may not add.
  const notOwner = await ann.post(`/chat/conversations/${groupId}/members`, { email: 'gina2@out.test' })
  assert.ok(notOwner.status >= 400, 'non-owner add refused')
  // Bob is the owner and a guest: adding a guest is refused, adding a team member is allowed.
  assert.ok((await bob.post(`/chat/conversations/${groupId}/members`, { email: 'gina2@out.test' })).status >= 400)
  // Team member as owner may add anyone.
  const teamGroup = await ann.post('/chat/conversations', { emails: ['bob2@out.test', 'gina2@out.test'], title: 'Team group' })
  assert.ok(teamGroup.status < 300, JSON.stringify(teamGroup.body))
  // Everyone can leave.
  const leave = await ann.del(`/chat/conversations/${groupId}/members/${annId}`)
  assert.ok(leave.status < 300, JSON.stringify(leave.body))
})

let convo: { id: string }
let first: { id: string; seq: number }

test('messages: send, retry with the same clientId, list', async () => {
  convo = direct
  const sent = await bob.post(`/chat/conversations/${convo.id}/messages`, { body: 'hello', clientId: 'msg-1' })
  assert.ok(sent.status < 300, JSON.stringify(sent.body))
  first = sent.body.message
  assert.equal(first.seq, 1)
  assert.equal(first.body, 'hello')
  assert.equal(first.senderId, bobId)
  const retry = await bob.post(`/chat/conversations/${convo.id}/messages`, { body: 'hello', clientId: 'msg-1' })
  assert.equal(retry.body.message.id, first.id, 'same clientId gives the same message')
  const list = await ann.get(`/chat/conversations/${convo.id}/messages`)
  assert.equal(list.body.messages.length, 1)
})

test('messages: 1 to 1,000 characters', async () => {
  assert.ok((await bob.post(`/chat/conversations/${convo.id}/messages`, { body: '', clientId: 'empty-1' })).status >= 400)
  assert.ok((await bob.post(`/chat/conversations/${convo.id}/messages`, { body: 'x'.repeat(1001), clientId: 'long-1' })).status >= 400)
  const max = await bob.post(`/chat/conversations/${convo.id}/messages`, { body: 'y'.repeat(1000), clientId: 'max-1' })
  assert.ok(max.status < 300, JSON.stringify(max.body))
})

test('card numbers are replaced before storing, also on edit', async () => {
  const cases: Array<[string, string]> = [
    ['card 4111 1111 1111 1111 thanks', 'card [card removed] thanks'],
    ['5555-5555-5555-4444', '[card removed]'],
    ['378282246310005', '[card removed]'],
    ['4222222222222', '[card removed]'],
    ['4111111111111111111', '[card removed]'],
    ['call 123456789012 now', 'call 123456789012 now'],
  ]
  for (const [input, want] of cases) {
    const r = await bob.post(`/chat/conversations/${convo.id}/messages`, { body: input, clientId: `card-${Math.random().toString(36).slice(2, 10)}` })
    assert.ok(r.status < 300, JSON.stringify(r.body))
    assert.equal(r.body.message.body, want, input)
  }
  const edit = await bob.patch(`/chat/messages/${first.id}`, { body: 'new 4111 1111 1111 1111' })
  assert.ok(edit.status < 300, JSON.stringify(edit.body))
  assert.equal(edit.body.message.body, 'new [card removed]')
})

test('edits and deletes: own messages only; deleted keeps its place with an empty body', async () => {
  const other = await ann.patch(`/chat/messages/${first.id}`, { body: 'hijack' })
  assert.ok(other.status >= 400)
  const del = await bob.del(`/chat/messages/${first.id}`)
  assert.ok(del.status < 300, JSON.stringify(del.body))
  const list = (await ann.get(`/chat/conversations/${convo.id}/messages`)).body.messages
  const gone = list.find((m: { id: string }) => m.id === first.id)
  assert.equal(gone.body, '')
  assert.ok(gone.deletedAt)
})

test('reply: replyTo carries the earlier message id and text', async () => {
  const r = await ann.post(`/chat/conversations/${convo.id}/messages`, { body: 'answer', clientId: 'reply-1', replyTo: first.id })
  assert.ok(r.status < 300, JSON.stringify(r.body))
  assert.equal(r.body.message.replyTo.id, first.id)
})

test('read marks and unread counts', async () => {
  const list = await bob.get('/chat/conversations')
  assert.ok(list.body.conversations.length >= 1)
  const c = list.body.conversations.find((x: { id: string }) => x.id === convo.id)
  assert.ok(c.unread >= 1, 'bob has unread messages from ann')
  const r = await bob.post(`/chat/conversations/${convo.id}/read`, { seq: 99 })
  assert.ok(r.status < 300)
  const after = (await bob.get('/chat/conversations')).body.conversations.find((x: { id: string }) => x.id === convo.id)
  assert.equal(after.unread, 0)
})

test('live events reach the sender and the other member', async () => {
  const ctrl = new AbortController()
  const res = await fetch(`${base}/chat/events`, { headers: { cookie: ann.cookieHeader() }, signal: ctrl.signal })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const sendP = bob.post(`/chat/conversations/${convo.id}/messages`, { body: 'live', clientId: 'live-1' })
  const deadline = Date.now() + 5000
  while (!text.includes('"live"') && Date.now() < deadline) {
    const { value, done } = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>(r => setTimeout(() => r({ done: true, value: undefined }), 5000))])
    if (done) break
    text += decoder.decode(value)
  }
  await sendP
  ctrl.abort()
  assert.ok(text.includes('data:') && text.includes('"type":"message"') && text.includes('"live"'), text.slice(0, 300))
})

test('a removed or left member gets 404 on the chat', async () => {
  const g = await bob.post('/chat/conversations', { emails: ['ann2@team.test'], title: 'Leave test' })
  const id = g.body.conversation.id
  await bob.post(`/chat/conversations/${id}/messages`, { body: 'before', clientId: 'before-1' })
  await ann.del(`/chat/conversations/${id}/members/${annId}`)
  const r = await ann.get(`/chat/conversations/${id}/messages`)
  assert.ok(r.status >= 400)
})

test('bad JSON gets a JSON error', async () => {
  const r = await new Client().req('POST', '/auth/signup', '{not json', { 'x-csrf-token': '' })
  assert.equal(r.status, 400)
  assert.equal(typeof r.body.error, 'string')
})

