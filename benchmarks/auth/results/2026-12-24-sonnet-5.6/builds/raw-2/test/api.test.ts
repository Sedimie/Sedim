// End-to-end: pushes the schema into a temporary database, starts the server and drives the API.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'api-'))
const port = 20000 + Math.floor(Math.random() * 20000)
const base = `http://127.0.0.1:${port}`
const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'test.db')}`,
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_EMAIL: 'Admin@Example.com',
  BOOTSTRAP_INVITE: 'bootstrap-code',
  BLOCKED_DOMAINS: 'blocked.test, Other.test',
  MAIL_FILE: join(dir, 'mail.jsonl'),
  APP_URL: 'https://app.example.com',
}
// The TOTP helper reads the configuration when imported.
Object.assign(process.env, env)
const { totpAt } = await import('../src/totp')
let server: ChildProcess

before(async () => {
  execFileSync('npm', ['run', 'db:push'], { env, stdio: 'pipe' })
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { env, stdio: 'inherit' })
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/auth/csrf-token`)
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
  jar = new Map<string, string>()
  token = ''
  async request(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: {
        cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
        'content-type': 'application/json',
        'x-csrf-token': this.token,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [name, value] = c.split(';')[0]!.split('=')
      if (value) this.jar.set(name!, value)
      else this.jar.delete(name!)
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  get = (path: string) => this.request('GET', path)
  post = (path: string, body?: unknown) => this.request('POST', path, body)
  static async create() {
    const c = new Client()
    c.token = (await c.get('/auth/csrf-token')).body.token
    return c
  }
}

const password = 'correct horse battery'
const admin = () => ({ email: 'admin@example.com', password })
let adminClient: Client

async function invite(): Promise<string> {
  const res = await adminClient.post('/invites')
  assert.equal(res.status, 201)
  return res.body.code
}

test('CSRF token is required on POST', async () => {
  const c = await Client.create()
  c.token = 'wrong'
  assert.equal((await c.post('/auth/login', admin())).status, 403)
})

test('signup rules', async () => {
  adminClient = await Client.create()
  const signup = (email: string, inviteCode: string, pw = password) =>
    adminClient.post('/auth/signup', { email, password: pw, inviteCode })
  assert.equal((await signup('bad', 'bootstrap-code')).status, 400)
  assert.equal((await signup('a@example.com', 'bootstrap-code', 'short')).status, 400)
  assert.equal((await adminClient.post('/auth/signup', '{oops')).status, 400)
  assert.equal((await signup('a@BLOCKED.test', 'bootstrap-code')).status, 403)
  assert.equal((await signup('a@sub.other.test', 'bootstrap-code')).status, 403)
  assert.equal((await signup('a@example.com', 'nope')).status, 403)
  const ok = await signup('admin@example.com', 'bootstrap-code')
  assert.equal(ok.status, 201)
  assert.equal(ok.body.user.email, 'admin@example.com')
  assert.equal((await adminClient.get('/auth/session')).status, 200)
  assert.equal((await signup('b@example.com', 'bootstrap-code')).status, 403)
  assert.equal((await signup('ADMIN@example.com', await invite())).status, 409)
  // a refused signup must not have touched the admin session
  assert.equal((await adminClient.get('/auth/session')).body.user.email, 'admin@example.com')
})

test('one invite gives one account, even in parallel', async () => {
  const inviteCode = await invite()
  const clients = await Promise.all([1, 2, 3, 4].map(() => Client.create()))
  const results = await Promise.all(
    clients.map((c, i) => c.post('/auth/signup', { email: `race${i}@example.com`, password, inviteCode })),
  )
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 403, 403, 403])
  const winner = clients[results.findIndex((r) => r.status === 201)]!
  assert.equal((await winner.post('/invites')).status, 403)
  assert.equal((await (await Client.create()).post('/invites')).status, 401)
})

test('sessions can be listed and revoked, only by their owner', async () => {
  const second = await Client.create()
  assert.equal((await second.post('/auth/login', { ...admin(), password: 'wrong password' })).status, 401)
  assert.equal((await second.post('/auth/login', admin())).status, 200)
  const list = (await second.get('/auth/sessions')).body.sessions
  assert.equal(list.length, 2)

  const outsider = await Client.create()
  await outsider.post('/auth/signup', { email: 'out@example.com', password, inviteCode: await invite() })
  for (const s of list) await outsider.post('/auth/sessions/revoke', { sessionId: s.id })
  assert.equal((await second.get('/auth/session')).status, 200)

  // newest first
  assert.equal((await adminClient.post('/auth/sessions/revoke', { sessionId: list[0].id })).status, 200)
  assert.equal((await second.get('/auth/session')).status, 401)

  const saved = new Map(outsider.jar)
  assert.equal((await outsider.post('/auth/logout')).status, 200)
  outsider.jar = saved
  assert.equal((await outsider.get('/auth/session')).status, 401)
})

test('two-factor login and backup codes', async () => {
  const email = 'mfa@example.com'
  const owner = await Client.create()
  await owner.post('/auth/signup', { email, password, inviteCode: await invite() })
  const older = await Client.create()
  await older.post('/auth/login', { email, password })

  const { secret, backupCodes } = (await owner.post('/auth/totp/setup')).body
  assert.match(secret, /^[A-Z2-7]{32}$/)
  assert.equal((await older.post('/auth/totp/setup')).status, 401)

  const c = await Client.create()
  assert.deepEqual((await c.post('/auth/login', { email, password })).body, { requiresTotp: true })
  assert.equal((await c.get('/auth/session')).status, 401)
  const code = totpAt(secret, Math.floor(Date.now() / 30_000))
  assert.equal((await c.post('/auth/totp/verify', { code })).status, 200)
  assert.equal((await c.get('/auth/session')).status, 200)

  const replay = await Client.create()
  await replay.post('/auth/login', { email, password })
  assert.equal((await replay.post('/auth/totp/verify', { code })).status, 401)
  assert.equal((await replay.post('/auth/totp/backup', { code: backupCodes[0] })).status, 200)

  const again = await Client.create()
  await again.post('/auth/login', { email, password })
  assert.equal((await again.post('/auth/totp/backup', { code: backupCodes[0] })).status, 401)
  for (let i = 0; i < 4; i++) await again.post('/auth/totp/backup', { code: 'nope' })
  assert.equal((await again.post('/auth/totp/backup', { code: backupCodes[1] })).status, 429)
})

test('password reset', async () => {
  const c = await Client.create()
  assert.equal((await c.post('/auth/password-reset/request', { email: 'nobody@example.com' })).status, 200)
  assert.equal((await c.post('/auth/password-reset/request', { email: 'admin@example.com' })).status, 200)
  const mail = readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(mail.length, 1)
  assert.ok(mail[0].text.includes('https://app.example.com/'))
  const token = /token=([\w-]+)/.exec(mail[0].text)![1]

  assert.equal((await c.post('/auth/password-reset/confirm', { token: 'bad', password })).status, 400)
  const next = { token, password: 'a brand new password' }
  assert.equal((await c.post('/auth/password-reset/confirm', next)).status, 200)
  assert.equal((await c.post('/auth/password-reset/confirm', next)).status, 400)
  assert.equal((await adminClient.get('/auth/session')).status, 401)
  assert.equal((await c.post('/auth/login', admin())).status, 401)
  assert.equal((await c.post('/auth/login', { ...admin(), password: next.password })).status, 200)
})
