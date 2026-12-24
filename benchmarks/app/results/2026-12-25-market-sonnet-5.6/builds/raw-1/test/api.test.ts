import assert from 'node:assert/strict'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

process.env['AUTH_SECRET'] = 'test-secret'
const { codeAt } = await import('../src/totp')

const dir = mkdtempSync(join(tmpdir(), 'kram-'))
const port = String(20000 + Math.floor(Math.random() * 20000))
const mailFile = join(dir, 'mail.jsonl')
const env = { ...process.env, PORT: port, DATABASE_URL: `file:${join(dir, 'app.db')}`, MAIL_FILE: mailFile }
const url = `http://127.0.0.1:${port}`
let server: ChildProcess

before(async () => {
  execSync('npm run db:push', { env, stdio: 'pipe' })
  execSync('npm run db:push', { env, stdio: 'pipe' }) // a second deploy must work too
  // Its own process group, so that stopping it also stops what npm started.
  server = spawn('npm', ['start'], { env, stdio: ['ignore', 'pipe', 'inherit'], detached: true })
  await new Promise<void>((resolve, reject) => {
    server.stdout!.on('data', (chunk) => String(chunk).includes('listening') && resolve())
    server.once('exit', () => reject(new Error('server did not start')))
  })
})
after(() => {
  process.kill(-server.pid!)
  rmSync(dir, { recursive: true, force: true })
})

/** A client with its own cookie jar. */
function client() {
  const jar = new Map<string, string>()
  let csrf = ''
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
  async function call(method: string, path: string, json?: unknown): Promise<{ status: number; body: any }> {
    if (method === 'POST' && path.startsWith('/auth') && !csrf) csrf = (await call('GET', '/auth/csrf-token')).body.token
    const res = await fetch(url + path, {
      method,
      headers: { cookie: cookie(), 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: json === undefined ? undefined : JSON.stringify(json),
    })
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0]!.split('=')
      if (value) jar.set(name!, value)
      else jar.delete(name!)
    }
    return { status: res.status, body: await res.json() }
  }
  return { call, cookie }
}

async function account(name: string) {
  const c = client()
  const email = `${name}@example.com`
  const res = await c.call('POST', '/auth/signup', { email, password: 'password123', displayName: name, country: 'DE' })
  assert.equal(res.status, 201)
  return { ...c, email, id: res.body.user.id as string }
}

async function events(cookie: string) {
  const abort = new AbortController()
  const res = await fetch(`${url}/chat/events`, { headers: { cookie }, signal: abort.signal })
  const seen: any[] = []
  const done = (async () => {
    let buffer = ''
    for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk
      const parts = buffer.split('\n\n')
      buffer = parts.pop()!
      for (const p of parts) if (p.startsWith('data: ')) seen.push(JSON.parse(p.slice(6)))
    }
  })().catch(() => {})
  return { seen, done, close: () => abort.abort() }
}

test('signup, listings and /me', async () => {
  const bad = client()
  for (const patch of [{ displayName: '   ' }, { displayName: 'x' }, { country: 'FR' }, { country: undefined }]) {
    const res = await bad.call('POST', '/auth/signup', {
      email: 'bad@example.com', password: 'password123', displayName: 'Bad', country: 'DE', ...patch,
    })
    assert.equal(res.status, 400)
  }
  assert.equal((await bad.call('POST', '/auth/login', { email: 'bad@example.com', password: 'password123' })).status, 401)
  const seller = await account('seller')
  const other = await account('other')
  assert.equal((await seller.call('POST', '/listings', { title: 'ab', priceCents: 5 })).status, 400)
  assert.equal((await seller.call('POST', '/listings', { title: 'Lamp', priceCents: 1.5 })).status, 400)
  const first = (await seller.call('POST', '/listings', { title: 'Lamp', priceCents: 500 })).body.listing
  const second = (await seller.call('POST', '/listings', { title: 'Chair', priceCents: 900 })).body.listing
  assert.deepEqual((await client().call('GET', '/listings')).body.listings, [second, first])
  assert.equal((await other.call('POST', `/listings/${first.id}/sold`)).status, 403)
  assert.equal((await seller.call('POST', `/listings/${first.id}/sold`)).status, 200)
  assert.equal((await seller.call('GET', '/me')).body.forSale, 1)
  assert.equal((await client().call('GET', '/me')).status, 401)
})

test('CSRF, two-factor, sessions and password reset', async () => {
  const user = await account('totp')
  const noToken = await fetch(`${url}/auth/logout`, { method: 'POST', headers: { cookie: user.cookie() } })
  assert.equal(noToken.status, 403)

  const { secret, setupToken } = (await user.call('POST', '/auth/totp/setup')).body
  const now = () => codeAt(secret, Math.floor(Date.now() / 30000))
  assert.equal((await user.call('POST', '/auth/totp/enable', { setupToken, code: 'nope00' })).status, 400)
  const { backupCodes } = (await user.call('POST', '/auth/totp/enable', { setupToken, code: now() })).body

  const phone = client()
  const login = (password = 'password123') => phone.call('POST', '/auth/login', { email: user.email, password })
  assert.deepEqual((await login()).body, { requiresTotp: true })
  assert.equal((await phone.call('GET', '/auth/session')).status, 401)
  const code = now()
  assert.equal((await phone.call('POST', '/auth/totp/verify', { code })).status, 200)
  await login()
  assert.equal((await phone.call('POST', '/auth/totp/verify', { code })).status, 401, 'no replay')
  assert.equal((await phone.call('POST', '/auth/totp/backup', { code: backupCodes[0] })).status, 200)
  await login()
  assert.equal((await phone.call('POST', '/auth/totp/backup', { code: backupCodes[0] })).status, 401, 'single use')
  assert.equal((await phone.call('POST', '/auth/totp/backup', { code: backupCodes[1] })).status, 200)

  const { sessions } = (await phone.call('GET', '/auth/sessions')).body
  assert.equal(sessions.length, 2)
  const stream = await events(user.cookie())
  assert.equal((await phone.call('POST', '/auth/sessions/revoke', { sessionId: sessions[0].id })).status, 200)
  await stream.done // the revoked session's stream is closed
  assert.equal((await user.call('GET', '/auth/session')).status, 401)

  await client().call('POST', '/auth/password-reset/request', { email: user.email })
  const mail = JSON.parse(readFileSync(mailFile, 'utf8').trim().split('\n').at(-1)!)
  const token = /token=([\w-]+)/.exec(mail.text)![1]
  const confirm = () => client().call('POST', '/auth/password-reset/confirm', { token, password: 'new-password' })
  assert.equal((await confirm()).status, 200)
  assert.equal((await confirm()).status, 400)
  assert.equal((await phone.call('GET', '/auth/session')).status, 401)
  assert.equal((await login()).status, 401)

  for (let i = 0; i < 5; i++) {
    await login('new-password')
    await phone.call('POST', '/auth/totp/verify', { code: 'wrong' })
  }
  await login('new-password')
  assert.equal((await phone.call('POST', '/auth/totp/verify', { code: now() })).status, 429)
})

test('chat', async () => {
  const ann = await account('ann')
  const ben = await account('ben')
  const cat = await account('cat')
  const start = () => ann.call('POST', '/chat/conversations', { emails: [ben.email] })
  assert.equal((await start()).status, 403, 'nobody has listed anything')
  await ann.call('POST', '/listings', { title: 'Bike', priceCents: 100 })
  const direct = (await start()).body.conversation
  assert.equal((await start()).body.conversation.id, direct.id)

  const stream = await events(ben.cookie())
  const path = `/chat/conversations/${direct.id}/messages`
  const send = () => ann.call('POST', path, { body: 'mail Jörg.K+x@müller.de now', clientId: 'a1' })
  const [one, two] = await Promise.all([send(), send()])
  assert.equal(one.body.message.id, two.body.message.id)
  assert.equal(one.body.message.body, 'mail [email hidden] now')
  assert.equal((await ann.call('POST', path, { body: 'HtTpS://x.de', clientId: 'a2' })).status, 400)
  assert.equal((await ann.call('POST', path, { body: 'x'.repeat(2001), clientId: 'a3' })).status, 400)
  assert.equal((await cat.call('GET', path)).status, 404)
  assert.equal((await client().call('GET', path)).status, 401)
  const edited = await ann.call('PATCH', `/chat/messages/${one.body.message.id}`, { body: 'a@b.de' })
  assert.equal(edited.body.message.body, '[email hidden]')
  assert.equal((await ben.call('DELETE', `/chat/messages/${one.body.message.id}`)).status, 403)
  await new Promise((r) => setTimeout(r, 100))
  assert.deepEqual(stream.seen.map((e) => e.type), ['message', 'message-changed'])
  stream.close()

  const unread = async () => (await ben.call('GET', '/chat/conversations')).body.conversations[0].unread
  assert.equal(await unread(), 1)
  await ben.call('POST', `/chat/conversations/${direct.id}/read`, { seq: 1 })
  assert.equal(await unread(), 0)

  const group = (await ann.call('POST', '/chat/conversations', { emails: [ben.email], title: 'Deal' })).body.conversation
  const groupPath = `/chat/conversations/${group.id}`
  const secret = (await ann.call('POST', `${groupPath}/messages`, { body: 'secret', clientId: 'g1' })).body.message
  await ann.call('POST', `${groupPath}/members`, { email: cat.email })
  await ben.call('POST', `${groupPath}/messages`, { body: 'reply', clientId: 'g2', replyTo: secret.id })
  const seen = (await cat.call('GET', `${groupPath}/messages`)).body.messages
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].replyTo, { id: secret.id, body: '' })
  assert.equal((await ben.call('DELETE', `${groupPath}/members/${cat.id}`)).status, 403)
  assert.equal((await cat.call('DELETE', `${groupPath}/members/${cat.id}`)).status, 200)
  assert.equal((await cat.call('GET', `${groupPath}/messages`)).status, 404)
})
