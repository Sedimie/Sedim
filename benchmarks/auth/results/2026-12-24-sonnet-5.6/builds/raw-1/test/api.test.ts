import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'app-test-'))
const PORT = '4317'
const env = {
  ...process.env,
  PORT,
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  MAIL_FILE: join(dir, 'mail.jsonl'),
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_EMAIL: 'Admin@Example.com',
  BOOTSTRAP_INVITE: 'bootstrap-code',
  BLOCKED_DOMAINS: 'blocked.test, Other.Test',
}
let server: ReturnType<typeof spawn>

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  // A second push against an existing database must also work.
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  server = spawn('node', ['--import', 'tsx', 'src/server.ts'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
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
  async call(method: string, path: string, body?: unknown, csrf = this.csrf) {
    const res = await fetch(`http://localhost:${PORT}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';') as [string]
      const i = pair.indexOf('=')
      this.jar.set(pair.slice(0, i), pair.slice(i + 1))
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  post = (path: string, body?: unknown) => this.call('POST', path, body)
  get = (path: string) => this.call('GET', path)
  static async create() {
    const c = new Client()
    c.csrf = (await c.get('/auth/csrf-token')).body.token
    return c
  }
}

function totpCode(secret: string, offset = 0): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  const n = mac.readUInt32BE(mac[19]! & 15) & 0x7fffffff
  return String(n % 1e6).padStart(6, '0')
}

const password = 'correct horse battery'
let admin: Client

const invite = async () => (await admin.post('/invites')).body.code as string
const signup = async (email: string, inviteCode: string) =>
  (await Client.create()).post('/auth/signup', { email, password, inviteCode })

test('CSRF is required, and bad bodies give 400', async () => {
  const c = await Client.create()
  assert.equal((await c.call('POST', '/auth/logout', {}, '')).status, 403)
  assert.equal((await c.call('POST', '/auth/logout', {}, 'wrong')).status, 403)
  assert.equal((await c.post('/auth/login', '{bad')).status, 400)
  assert.equal((await c.post('/auth/signup', {})).status, 400)
})

test('signup rules and invites', async () => {
  assert.equal((await signup('admin@example.com', 'nope')).status, 403)
  assert.equal((await signup('eve@example.com', 'bootstrap-code')).status, 403)
  admin = await Client.create()
  const created = await admin.post('/auth/signup', {
    email: 'admin@example.com', password, inviteCode: 'bootstrap-code',
  })
  assert.equal(created.status, 201)
  assert.equal((await admin.get('/auth/session')).body.user.email, 'admin@example.com')

  const code = await invite()
  for (const email of ['a@blocked.test', 'a@OTHER.test', 'a@sub.blocked.test', 'a@blocked.test.']) {
    assert.equal((await signup(email, code)).status, 403, email)
  }
  // Concurrent use of one code creates exactly one account.
  const results = await Promise.all([1, 2, 3, 4].map((i) => signup(`race${i}@example.com`, code)))
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403, 403])
  assert.equal((await signup('ADMIN@example.com', await invite())).status, 403)
  const winner = results.find((r) => r.status === 201)!.body.user.email
  assert.equal((await signup(winner, await invite())).status, 409)

  const user = await Client.create()
  await user.post('/auth/signup', { email: 'bob@example.com', password, inviteCode: await invite() })
  assert.equal((await user.post('/invites')).status, 403)
  assert.equal((await (await Client.create()).post('/invites')).status, 401)
})

test('login, session listing and revocation', async () => {
  const [a, b] = [await Client.create(), await Client.create()]
  const creds = { email: 'bob@example.com', password }
  assert.equal((await a.post('/auth/login', { ...creds, password: 'wrong-password' })).status, 401)
  assert.equal((await a.post('/auth/login', creds)).status, 200)
  assert.equal((await b.post('/auth/login', creds)).status, 200)
  const list = (await a.get('/auth/sessions')).body.sessions
  assert.ok(list.length >= 2)

  const adminId = (await admin.get('/auth/sessions')).body.sessions[0].id
  assert.equal((await a.post('/auth/sessions/revoke', { sessionId: adminId })).status, 200)
  assert.equal((await admin.get('/auth/session')).status, 200)

  const bId = (await b.get('/auth/sessions')).body.sessions.at(-1).id
  assert.equal((await a.post('/auth/sessions/revoke', { sessionId: bId })).status, 200)
  assert.equal((await b.get('/auth/session')).status, 401)

  const stolen = new Map(a.jar)
  assert.equal((await a.post('/auth/logout')).status, 200)
  a.jar = stolen
  assert.equal((await a.get('/auth/session')).status, 401)
})

test('two-factor, backup codes and password reset', async () => {
  const email = 'carol@example.com'
  const user = await Client.create()
  await user.post('/auth/signup', { email, password, inviteCode: await invite() })
  const { secret, backupCodes } = (await user.post('/auth/totp/setup')).body
  assert.match(secret, /^[A-Z2-7]{32}$/)

  const login = async (pw = password) => {
    const c = await Client.create()
    const res = await c.post('/auth/login', { email, password: pw })
    return { c, res }
  }
  const first = await login()
  assert.deepEqual(first.res.body, { requiresTotp: true })
  assert.equal((await first.c.get('/auth/session')).status, 401)
  assert.equal((await first.c.post('/auth/totp/setup')).status, 401)
  const code = totpCode(secret)
  assert.equal((await first.c.post('/auth/totp/verify', { code })).status, 200)
  assert.equal((await first.c.get('/auth/session')).status, 200)

  const second = await login()
  assert.equal((await second.c.post('/auth/totp/verify', { code })).status, 401, 'replay')
  assert.equal((await second.c.post('/auth/totp/backup', { code: backupCodes[0] })).status, 200)
  const third = await login()
  assert.equal((await third.c.post('/auth/totp/backup', { code: backupCodes[0] })).status, 401)

  const anon = await Client.create()
  assert.equal((await anon.post('/auth/password-reset/request', { email: 'nobody@example.com' })).status, 200)
  assert.equal((await anon.post('/auth/password-reset/request', { email })).status, 200)
  const mails = readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(mails.length, 1)
  const token = /token=([\w-]+)/.exec(mails[0].text)![1]!
  const next = 'a brand new password'
  assert.equal((await anon.post('/auth/password-reset/confirm', { token: 'bad', password: next })).status, 400)
  assert.equal((await anon.post('/auth/password-reset/confirm', { token, password: next })).status, 200)
  assert.equal((await anon.post('/auth/password-reset/confirm', { token, password: next })).status, 400)
  assert.equal((await user.get('/auth/session')).status, 401)
  assert.equal((await third.c.post('/auth/totp/backup', { code: backupCodes[1] })).status, 401)
  assert.equal((await login()).res.status, 401)
  assert.deepEqual((await login(next)).res.body, { requiresTotp: true })
})

test('repeated wrong passwords are rate limited', async () => {
  const c = await Client.create()
  const statuses = []
  for (let i = 0; i < 11; i++) {
    statuses.push((await c.post('/auth/login', { email: 'x@example.com', password: 'wrong-password' })).status)
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})
