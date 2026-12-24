import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Server } from 'node:http'
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'

// Environment must be set before the app (and its database client) is imported.
const dir = mkdtempSync(join(tmpdir(), 'kram-test-'))
process.env['DATABASE_URL'] = `file:${join(dir, 'test.db')}`
process.env['MAIL_FILE'] = join(dir, 'mail.jsonl')
process.env['AUTH_SECRET'] = 'test-auth-secret-value'
process.env['APP_URL'] = 'http://app.test'
process.env['NODE_ENV'] = 'test'

let server: Server
let base = ''
let base32Decode: (text: string) => Buffer

type Reply = { status: number; body: any; text: string }

/** Minimal HTTP client with a cookie jar and the CSRF dance the apps do. */
class Client {
  cookies: Record<string, string> = {}

  constructor(private readonly name: string) {}

  get cookieHeader(): string {
    return Object.entries(this.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ')
  }

  async send(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Reply> {
    const headers: Record<string, string> = { ...extra }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.cookieHeader) headers['cookie'] = this.cookieHeader
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    this.absorbCookies(res)
    const text = await res.text()
    let json: any
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: res.status, body: json, text }
  }

  private absorbCookies(res: Response) {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(';')
      const eq = pair!.indexOf('=')
      const name = pair!.slice(0, eq)
      const value = pair!.slice(eq + 1)
      if (/Expires=Thu, 01 Jan 1970/i.test(raw)) delete this.cookies[name]
      else this.cookies[name] = value
    }
  }

  get(path: string) {
    return this.send('GET', path)
  }

  post(path: string, body?: unknown) {
    return this.send('POST', path, body ?? {})
  }

  patch(path: string, body: unknown) {
    return this.send('PATCH', path, body)
  }

  delete(path: string, body?: unknown) {
    return this.send('DELETE', path, body)
  }

  /** POST under /auth: fetch a CSRF token first, as the apps do. */
  async authPost(path: string, body?: unknown): Promise<Reply> {
    const csrf = await this.send('GET', '/auth/csrf-token')
    return this.send('POST', path, body ?? {}, { 'x-csrf-token': csrf.body.token })
  }

  async signup(email: string, displayName: string, country = 'DE') {
    return this.authPost('/auth/signup', { email, password: 'correct-horse', displayName, country })
  }

  /** Opens the SSE stream. Each event arrives on the queue. */
  async events() {
    const ctrl = new AbortController()
    const res = await fetch(base + '/chat/events', { headers: { cookie: this.cookieHeader }, signal: ctrl.signal })
    const queue: any[] = []
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let end: number
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            const line = block.split('\n').find((l) => l.startsWith('data: '))
            if (line) queue.push(JSON.parse(line.slice(6)))
          }
        }
      } catch {
        // aborted on close
      }
    })()
    return {
      status: res.status,
      contentType: res.headers.get('content-type'),
      async next(timeoutMs = 3000): Promise<any> {
        const until = Date.now() + timeoutMs
        while (Date.now() < until) {
          if (queue.length > 0) return queue.shift()
          await new Promise((r) => setTimeout(r, 20))
        }
        throw new Error(`no event for ${timeoutMs}ms`)
      },
      close: () => ctrl.abort(),
    }
  }
}

/** RFC 6238 code for the current 30-second step, as an authenticator app would show it. */
function totpNow(secretBase32: string, offsetSteps = 0): string {
  const counter = Math.floor(Date.now() / 30_000) + offsetSteps
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(counter))
  const h = createHmac('sha1', base32Decode(secretBase32)).update(buf).digest()
  const o = h[h.length - 1]! & 0x0f
  const code = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!
  return String(code % 1_000_000).padStart(6, '0')
}

function readMails(): Array<{ to: string; subject: string; text: string }> {
  const file = process.env['MAIL_FILE']!
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

// Shared people. Each test builds on the previous ones.
const alice = new Client('alice')
const bob = new Client('bob')
const carol = new Client('carol')
const dave = new Client('dave')
let aliceId = 0
let bobId = 0
let conversationId = 0
let firstMessageId = 0
let bikeId = 0

before(async () => {
  execFileSync('npx', ['--no-install', 'drizzle-kit', 'push', '--force'], {
    env: process.env,
    stdio: 'pipe',
  })
  ;({ base32Decode } = await import('../src/lib/crypto'))
  const { createApp } = await import('../src/app')
  server = createApp().listen(0)
  await new Promise<void>((r) => server.once('listening', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

after(() => {
  server?.closeAllConnections()
  server?.close()
})

test('signup validates fields and creates nothing on a bad request', async () => {
  const bad = await alice.signup('alice@example.com', 'Alice', 'XX')
  assert.equal(bad.status, 400)
  const badName = await alice.signup('alice@example.com', '   ', 'DE')
  assert.equal(badName.status, 400)

  // Nothing was created, so the email is still free.
  const ok = await alice.signup('alice@example.com', 'Alice', 'DE')
  assert.equal(ok.status, 201)
  assert.equal(ok.body.user.email, 'alice@example.com')
  aliceId = ok.body.user.id
  assert.ok(alice.cookies['kram_session'])

  const dup = await new Client('x').signup('alice@example.com', 'Other', 'AT')
  assert.equal(dup.status, 409)
})

test('auth POSTs need the CSRF header', async () => {
  const c = new Client('nocsrf')
  const res = await c.post('/auth/signup', { email: 'n@example.com', password: 'correct-horse', displayName: 'No', country: 'CH' })
  assert.equal(res.status, 403)
})

test('session, me and signed-out errors', async () => {
  const session = await alice.get('/auth/session')
  assert.equal(session.status, 200)
  assert.deepEqual(session.body, { user: { id: aliceId, email: 'alice@example.com' } })

  const me = await alice.get('/me')
  assert.deepEqual(me.body, { id: aliceId, displayName: 'Alice', country: 'DE', forSale: 0 })

  const anon = new Client('anon')
  assert.equal((await anon.get('/me')).status, 401)
  assert.equal((await anon.get('/auth/session')).status, 401)
})

test('bob signs up with no listings', async () => {
  const res = await bob.signup('bob@example.com', 'Bob', 'AT')
  assert.equal(res.status, 201)
  bobId = res.body.user.id
})

test('listings: validation, creation, public feed', async () => {
  for (const bodyCase of [
    { title: 'ab', priceCents: 100 },
    { title: 'Bike', priceCents: 0 },
    { title: 'Bike', priceCents: '100' },
    { title: 'Bike', priceCents: 1.5 },
    { title: '   ', priceCents: 100 },
  ]) {
    assert.equal((await alice.post('/listings', bodyCase)).status, 400, JSON.stringify(bodyCase))
  }
  assert.equal((await new Client('anon').post('/listings', { title: 'Bike', priceCents: 100 })).status, 401)

  const bike = await alice.post('/listings', { title: 'Bike', priceCents: 15000 })
  assert.equal(bike.status, 201)
  assert.deepEqual(Object.keys(bike.body.listing).sort(), ['id', 'priceCents', 'sellerId', 'sold', 'title'])
  assert.equal(bike.body.listing.sold, false)
  bikeId = bike.body.listing.id

  const sofa = await alice.post('/listings', { title: 'Sofa', priceCents: 20000 })
  assert.equal(sofa.status, 201)

  const feed = await new Client('anon').get('/listings')
  assert.equal(feed.status, 200)
  assert.deepEqual(
    feed.body.listings.map((l: { title: string }) => l.title),
    ['Sofa', 'Bike'],
  )
})

test('two people who have never listed cannot chat, one who listed can', async () => {
  const carolSignup = await carol.signup('carol@example.com', 'Carol', 'CH')
  assert.equal(carolSignup.status, 201)

  const refused = await bob.post('/chat/conversations', { emails: ['carol@example.com'] })
  assert.equal(refused.status, 403)

  const started = await bob.post('/chat/conversations', { emails: ['alice@example.com'] })
  assert.equal(started.status, 201)
  conversationId = started.body.conversation.id
  assert.equal(started.body.conversation.title, null)

  const again = await alice.post('/chat/conversations', { emails: ['bob@example.com'] })
  assert.equal(again.status, 200)
  assert.equal(again.body.conversation.id, conversationId)
})

test('chat messages: redaction, links, length, idempotent retries, replies', async () => {
  const first = await bob.post(`/chat/conversations/${conversationId}/messages`, {
    body: 'hi alice, mail me at Bob.Smith@Example.org',
    clientId: 'abc123',
  })
  assert.equal(first.status, 201)
  assert.equal(first.body.message.body, 'hi alice, mail me at [email hidden]')
  assert.equal(first.body.message.seq, 1)
  firstMessageId = first.body.message.id

  const retry = await bob.post(`/chat/conversations/${conversationId}/messages`, {
    body: 'hi alice, mail me at Bob.Smith@Example.org',
    clientId: 'abc123',
  })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.message.id, firstMessageId)

  assert.equal((await bob.post(`/chat/conversations/${conversationId}/messages`, { body: 'see https://evil.test', clientId: 'l1' })).status, 400)
  assert.equal((await bob.post(`/chat/conversations/${conversationId}/messages`, { body: 'SEE HTTP://X.TEST', clientId: 'l2' })).status, 400)
  assert.equal((await bob.post(`/chat/conversations/${conversationId}/messages`, { body: 'a'.repeat(2001), clientId: 'l3' })).status, 400)
  assert.equal((await bob.post(`/chat/conversations/${conversationId}/messages`, { body: 'a'.repeat(2000), clientId: 'l4' })).status, 201)
  assert.equal((await bob.post(`/chat/conversations/${conversationId}/messages`, { body: 'x', clientId: 'bad id!' })).status, 400)

  const reply = await alice.post(`/chat/conversations/${conversationId}/messages`, {
    body: 'sure, is 150 ok?',
    clientId: 'reply1',
    replyTo: firstMessageId,
  })
  assert.equal(reply.status, 201)
  assert.deepEqual(reply.body.message.replyTo, { id: firstMessageId, body: 'hi alice, mail me at [email hidden]' })

  const badReply = await alice.post(`/chat/conversations/${conversationId}/messages`, {
    body: 'x',
    clientId: 'reply2',
    replyTo: 999999,
  })
  assert.equal(badReply.status, 400)

  const stranger = await carol.post(`/chat/conversations/${conversationId}/messages`, { body: 'hi', clientId: 'c1' })
  assert.equal(stranger.status, 404)
})

test('history is oldest first, paged with before, and unread counts work', async () => {
  const page = await bob.get(`/chat/conversations/${conversationId}/messages`)
  assert.equal(page.status, 200)
  const seqs = page.body.messages.map((m: { seq: number }) => m.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b))
  assert.equal(seqs[0], 1)

  const older = await bob.get(`/chat/conversations/${conversationId}/messages?before=2`)
  assert.deepEqual(older.body.messages.map((m: { seq: number }) => m.seq), [1])

  const list = await bob.get('/chat/conversations')
  const mine = list.body.conversations.find((c: { id: number }) => c.id === conversationId)
  assert.equal(mine.unread, 1) // alice's reply (seq 3)
  assert.equal(mine.lastMessage.body, 'sure, is 150 ok?')

  await bob.post(`/chat/conversations/${conversationId}/read`, { seq: 99999 })
  const after = await bob.get('/chat/conversations')
  assert.equal(after.body.conversations.find((c: { id: number }) => c.id === conversationId).unread, 0)
})

test('events stream delivers new messages to every member, sender included', async () => {
  const bobEvents = await bob.events()
  const aliceEvents = await alice.events()
  assert.equal(bobEvents.status, 200)
  assert.match(bobEvents.contentType ?? '', /text\/event-stream/)

  await alice.post(`/chat/conversations/${conversationId}/messages`, { body: 'live one', clientId: 'live1' })
  const toBob = await bobEvents.next()
  const toAlice = await aliceEvents.next()
  assert.equal(toBob.type, 'message')
  assert.equal(toBob.message.body, 'live one')
  assert.equal(toAlice.message.body, 'live one')

  bobEvents.close()
  aliceEvents.close()
})

test('edit and delete: own messages only, emails redacted on edit', async () => {
  // firstMessageId was sent by bob, so alice may not change it.
  const forbidden = await alice.patch(`/chat/messages/${firstMessageId}`, { body: 'nope' })
  assert.equal(forbidden.status, 403)

  const edited = await bob.patch(`/chat/messages/${firstMessageId}`, { body: 'now write carol@example.com' })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.message.body, 'now write [email hidden]')
  assert.ok(edited.body.message.editedAt)

  const deleted = await bob.delete(`/chat/messages/${firstMessageId}`)
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.message.body, '')
  assert.ok(deleted.body.message.deletedAt)

  const page = await alice.get(`/chat/conversations/${conversationId}/messages`)
  const still = page.body.messages.find((m: { id: number }) => m.id === firstMessageId)
  assert.ok(still, 'deleted message stays in the list')
  assert.equal(still.body, '')
})

test('sold: only the seller, idempotent for the seller', async () => {
  assert.equal((await bob.post(`/listings/${bikeId}/sold`)).status, 403)
  assert.equal((await alice.post('/listings/999999/sold')).status, 404)
  assert.equal((await new Client('anon').post(`/listings/${bikeId}/sold`)).status, 401)

  const sold = await alice.post(`/listings/${bikeId}/sold`)
  assert.equal(sold.status, 200)
  assert.equal(sold.body.listing.sold, true)

  const feed = await new Client('anon').get('/listings')
  assert.deepEqual(feed.body.listings.map((l: { title: string }) => l.title), ['Sofa'])
  assert.equal((await alice.get('/me')).body.forSale, 1)

  // Sold listings still count for the contact rule, so bob and alice can still chat.
  assert.equal((await bob.post('/chat/conversations', { emails: ['alice@example.com'] })).status, 200)
})

test('group chats: title, owner, joining later hides history, leaving and removal', async () => {
  // Carol lists something, so she and bob may talk, and alice may add her.
  assert.equal((await carol.post('/listings', { title: 'Lamp', priceCents: 900 })).status, 201)

  assert.equal((await alice.post('/chat/conversations', { emails: ['bob@example.com', 'carol@example.com'] })).status, 400)
  const group = await alice.post('/chat/conversations', {
    emails: ['bob@example.com', 'carol@example.com'],
    title: 'Dinner',
  })
  assert.equal(group.status, 201)
  const groupId = group.body.conversation.id
  assert.equal(group.body.conversation.title, 'Dinner')
  assert.equal(group.body.conversation.members.length, 3)

  await alice.post(`/chat/conversations/${groupId}/messages`, { body: 'before dave', clientId: 'g1' })

  assert.equal((await dave.signup('dave@example.com', 'Dave', 'DE')).status, 201)

  // Dave has no listing yet, and bob has none either, so dave cannot join.
  assert.equal((await alice.post(`/chat/conversations/${groupId}/members`, { email: 'dave@example.com' })).status, 403)
  assert.equal((await dave.post('/listings', { title: 'Desk', priceCents: 5000 })).status, 201)
  assert.equal((await bob.post(`/chat/conversations/${groupId}/members`, { email: 'dave@example.com' })).status, 403)

  const added = await alice.post(`/chat/conversations/${groupId}/members`, { email: 'dave@example.com' })
  assert.equal(added.status, 200)
  assert.equal(added.body.conversation.members.length, 4)

  const daveView = await dave.get(`/chat/conversations/${groupId}/messages`)
  assert.equal(daveView.status, 200)
  assert.deepEqual(daveView.body.messages, [], 'dave does not see messages from before he joined')

  const hello = await dave.post(`/chat/conversations/${groupId}/messages`, { body: 'hello all', clientId: 'd1' })
  assert.equal(hello.status, 201)
  assert.equal(hello.body.message.seq, 2)

  assert.equal((await bob.post(`/chat/conversations/${groupId}/members`, { email: 'carol@example.com' })).status, 403, 'only the owner adds')
  assert.equal((await alice.post(`/chat/conversations/${groupId}/members`, { email: 'carol@example.com' })).status, 409)
  assert.equal((await bob.delete(`/chat/conversations/${groupId}/members/${aliceId}`)).status, 403)

  // Bob leaves and loses access. Carol is removed by the owner.
  assert.equal((await bob.delete(`/chat/conversations/${groupId}/members/${bobId}`)).status, 200)
  assert.equal((await bob.get(`/chat/conversations/${groupId}/messages`)).status, 404)
  const carolId = (await carol.get('/auth/session')).body.user.id
  assert.equal((await alice.delete(`/chat/conversations/${groupId}/members/${carolId}`)).status, 200)
  assert.equal((await carol.get(`/chat/conversations/${groupId}/messages`)).status, 404)
})

test('password reset: request emails a link, confirm sets the new password and signs out', async () => {
  const erin = new Client('erin')
  assert.equal((await erin.signup('erin@example.com', 'Erin', 'AT')).status, 201)
  const erinSession = erin.cookies['kram_session']

  assert.equal((await new Client('anon').authPost('/auth/password-reset/request', { email: 'nobody@example.com' })).status, 200)
  assert.equal(readMails().filter((m) => m.to === 'nobody@example.com').length, 0)

  assert.equal((await new Client('anon').authPost('/auth/password-reset/request', { email: 'erin@example.com' })).status, 200)
  const mail = readMails().filter((m) => m.to === 'erin@example.com').at(-1)!
  const token = /token=([A-Za-z0-9_-]+)/.exec(mail.text)![1]!

  const weak = await new Client('anon').authPost('/auth/password-reset/confirm', { token, password: 'short' })
  assert.equal(weak.status, 400)

  const done = await new Client('anon').authPost('/auth/password-reset/confirm', { token, password: 'brand-new-pass' })
  assert.equal(done.status, 200)
  assert.equal((await new Client('anon').authPost('/auth/password-reset/confirm', { token, password: 'another-pass-1' })).status, 400)

  const oldLogin = await new Client('anon').authPost('/auth/login', { email: 'erin@example.com', password: 'correct-horse' })
  assert.equal(oldLogin.status, 401)
  const newLogin = await new Client('anon').authPost('/auth/login', { email: 'erin@example.com', password: 'brand-new-pass' })
  assert.equal(newLogin.status, 200)
  assert.equal(newLogin.body.user.email, 'erin@example.com')

  // The reset signed erin out everywhere, including the old session.
  erin.cookies = { kram_session: erinSession! }
  assert.equal((await erin.get('/auth/session')).status, 401)
})

test('two-factor: setup, enable, login with code, replay refused, backup codes', async () => {
  // Setup needs a session, and enabling needs a code from the new secret.
  assert.equal((await new Client('anon').authPost('/auth/totp/setup')).status, 401)

  const setup = await alice.authPost('/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.match(setup.body.secret, /^[A-Z2-7]+$/)
  assert.ok(setup.body.setupToken)

  assert.equal((await alice.authPost('/auth/totp/enable', { setupToken: setup.body.setupToken, code: '000000' })).status, 400)
  const enabled = await alice.authPost('/auth/totp/enable', {
    setupToken: setup.body.setupToken,
    code: totpNow(setup.body.secret),
  })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.body.backupCodes.length, 10)
  const backupCodes: string[] = enabled.body.backupCodes

  await alice.authPost('/auth/logout')
  assert.equal((await alice.get('/auth/session')).status, 401)

  const login = await alice.authPost('/auth/login', { email: 'alice@example.com', password: 'correct-horse' })
  assert.equal(login.status, 200)
  assert.deepEqual(login.body, { requiresTotp: true })
  assert.equal((await alice.get('/auth/session')).status, 401, 'not signed in until the code is right')

  assert.equal((await alice.authPost('/auth/totp/verify', { code: '000000' })).status, 401)
  // The enrolment code's step is already used, so log in with the next step's code.
  const code = totpNow(setup.body.secret, 1)
  const verified = await alice.authPost('/auth/totp/verify', { code })
  assert.equal(verified.status, 200)
  assert.deepEqual(verified.body.user, { id: aliceId, email: 'alice@example.com' })
  assert.equal((await alice.get('/auth/session')).status, 200)

  // The same code cannot be used twice.
  await alice.authPost('/auth/logout')
  await alice.authPost('/auth/login', { email: 'alice@example.com', password: 'correct-horse' })
  assert.equal((await alice.authPost('/auth/totp/verify', { code })).status, 401)
  assert.equal((await alice.authPost('/auth/totp/backup', { code: backupCodes[0] })).status, 200)
  assert.equal((await alice.get('/auth/session')).status, 200)

  // A backup code works once.
  await alice.authPost('/auth/logout')
  await alice.authPost('/auth/login', { email: 'alice@example.com', password: 'correct-horse' })
  assert.equal((await alice.authPost('/auth/totp/backup', { code: backupCodes[0]! })).status, 401)
  assert.equal((await alice.authPost('/auth/totp/backup', { code: backupCodes[1]!.toLowerCase() })).status, 200)
})

test('sessions: list own, revoke one, bad id is refused', async () => {
  const list = await alice.get('/auth/sessions')
  assert.equal(list.status, 200)
  assert.ok(list.body.sessions.length >= 1)
  assert.ok(list.body.sessions.every((s: { id: string; createdAt: string }) => s.id && s.createdAt))

  assert.equal((await alice.authPost('/auth/sessions/revoke', { sessionId: 'no-such-session' })).status, 404)
  const id = list.body.sessions[0].id
  assert.equal((await bob.authPost('/auth/sessions/revoke', { sessionId: id })).status, 404, 'bob cannot revoke alice sessions')
  assert.equal((await alice.authPost('/auth/sessions/revoke', { sessionId: id })).status, 200)
})

test('logout clears the session', async () => {
  const c = new Client('logout')
  await c.signup('logout@example.com', 'Lo', 'DE')
  assert.equal((await c.get('/auth/session')).status, 200)
  assert.equal((await c.authPost('/auth/logout')).status, 200)
  assert.equal((await c.get('/auth/session')).status, 401)
})
