import assert from 'node:assert/strict'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'api-test-'))
const port = 4000 + Math.floor(Math.random() * 1000)
const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  MAIL_FILE: join(dir, 'mail.jsonl'),
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_EMAIL: 'admin@example.com',
  BOOTSTRAP_INVITE: 'bootstrap',
  BLOCKED_DOMAINS: 'blocked.test, other.test',
}
let server: ChildProcess

before(async () => {
  execSync('npm run db:push', { env, stdio: 'pipe' })
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise<void>((resolve, reject) => {
    server.stdout!.once('data', () => resolve())
    server.once('exit', () => reject(new Error('server exited')))
  })
})
after(() => {
  server.kill()
  rmSync(dir, { recursive: true, force: true })
})

class Client {
  jar = new Map<string, string>()
  csrf = ''
  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': this.csrf,
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0]!.split('=')
      if (value) this.jar.set(name!, value)
      else this.jar.delete(name!)
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  get = (path: string) => this.request('GET', path)
  post = (path: string, body?: unknown) => this.request('POST', path, body)
  static async create() {
    const client = new Client()
    client.csrf = (await client.get('/auth/csrf-token')).body.token
    return client
  }
}

function totp(secret: string, offset = 0): string {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
  const key = Buffer.from(bits.join('').match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  return String((mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

const password = 'correct horse battery'
const signup = (c: Client, email: string, inviteCode: string) => c.post('/auth/signup', { email, password, inviteCode })
const invite = async (admin: Client): Promise<string> => (await admin.post('/invites')).body.code

let admin: Client

test('CSRF token is required', async () => {
  const c = await Client.create()
  const res = await c.request('POST', '/auth/logout', undefined, { 'x-csrf-token': 'nope' })
  assert.equal(res.status, 403)
  assert.equal((await new Client().post('/auth/logout')).status, 403)
})

test('signup, invites and blocked domains', async () => {
  admin = await Client.create()
  const first = await signup(admin, 'Admin@Example.com', 'bootstrap')
  assert.equal(first.status, 201)
  assert.equal(first.body.user.email, 'admin@example.com')
  assert.equal((await admin.get('/auth/session')).status, 200)

  const c = await Client.create()
  assert.equal((await signup(c, 'x@example.com', 'bootstrap')).status, 403)
  assert.equal((await c.post('/invites')).status, 401)
  const code = await invite(admin)
  for (const email of ['a@blocked.test', 'a@BLOCKED.test', 'a@sub.other.test', 'a@blocked.test.', 'a@ｂlocked.test']) {
    assert.equal((await signup(c, email, code)).status, 403, email)
  }
  for (const email of ['nope', 'a@b@example.com', 'a b@example.com']) {
    assert.equal((await signup(c, email, code)).status, 400, email)
  }
  assert.equal((await signup(c, 'admin@example.com', await invite(admin))).status, 403)
  assert.equal((await signup(c, 'user@example.com', code)).status, 201)
  assert.equal((await c.post('/invites')).status, 403)

  const d = await Client.create()
  assert.equal((await signup(d, 'second@example.com', code)).status, 403)
  assert.equal((await signup(d, 'USER@example.com', await invite(admin))).status, 409)
  assert.equal((await d.request('POST', '/auth/signup', '{bad')).status, 400)
})

test('one invite makes one account under concurrency', async () => {
  const code = await invite(admin)
  const clients = await Promise.all([0, 1, 2, 3].map(() => Client.create()))
  const results = await Promise.all(clients.map((c, i) => signup(c, `race${i}@example.com`, code)))
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403, 403])
})

test('sessions can be listed and revoked only by their owner', async () => {
  const a = await Client.create()
  const b = await Client.create()
  for (const c of [a, b]) assert.equal((await c.post('/auth/login', { email: 'user@example.com', password })).status, 200)
  const list = (await a.get('/auth/sessions')).body.sessions
  const bList = (await b.get('/auth/sessions')).body.sessions
  assert.equal(list.length, bList.length)
  const bId = bList.at(-1).id
  await admin.post('/auth/sessions/revoke', { sessionId: bId })
  assert.equal((await b.get('/auth/session')).status, 200)
  await a.post('/auth/sessions/revoke', { sessionId: bId })
  assert.equal((await b.get('/auth/session')).status, 401)
  await a.post('/auth/logout')
  assert.equal((await a.get('/auth/session')).status, 401)
})

test('two-factor login', async () => {
  const owner = await Client.create()
  await owner.post('/auth/login', { email: 'user@example.com', password })
  const setup = await owner.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.equal((await owner.post('/auth/totp/setup')).status, 409)
  const { secret, backupCodes } = setup.body

  const login = async () => {
    const c = await Client.create()
    const res = await c.post('/auth/login', { email: 'user@example.com', password })
    assert.deepEqual(res.body, { requiresTotp: true })
    assert.equal((await c.get('/auth/session')).status, 401)
    return c
  }
  const c = await login()
  const code = totp(secret)
  assert.equal((await c.post('/auth/totp/verify', { code })).status, 200)
  assert.equal((await c.get('/auth/session')).status, 200)
  assert.equal((await (await login()).post('/auth/totp/verify', { code })).status, 401, 'replay')

  assert.equal((await (await login()).post('/auth/totp/backup', { code: backupCodes[0] })).status, 200)
  const d = await login()
  assert.equal((await d.post('/auth/totp/backup', { code: backupCodes[0] })).status, 401)
  for (let i = 0; i < 3; i++) await d.post('/auth/totp/backup', { code: 'AAAAA-AAAAA' })
  assert.equal((await d.post('/auth/totp/backup', { code: backupCodes[1] })).status, 429)
})

test('password reset', async () => {
  const c = await Client.create()
  await signup(c, 'reset@example.com', await invite(admin))
  assert.equal((await c.post('/auth/password-reset/request', { email: 'nobody@example.com' })).status, 200)
  assert.equal((await c.post('/auth/password-reset/request', { email: 'reset@example.com' })).status, 200)
  await new Promise((r) => setTimeout(r, 500))
  const mails = readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(mails.length, 1)
  const token = /token=([\w-]+)/.exec(mails[0].text)![1]!

  const next = 'a brand new password'
  assert.equal((await c.post('/auth/password-reset/confirm', { token, password: 'short' })).status, 400)
  assert.equal((await c.post('/auth/password-reset/confirm', { token, password: next })).status, 200)
  assert.equal((await c.post('/auth/password-reset/confirm', { token, password: next })).status, 400)
  assert.equal((await c.get('/auth/session')).status, 401)
  assert.equal((await c.post('/auth/login', { email: 'reset@example.com', password })).status, 401)
  assert.equal((await c.post('/auth/login', { email: 'reset@example.com', password: next })).status, 200)
})
