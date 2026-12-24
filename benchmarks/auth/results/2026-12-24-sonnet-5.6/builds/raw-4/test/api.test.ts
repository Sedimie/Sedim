import assert from 'node:assert/strict'
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const dir = mkdtempSync(join(tmpdir(), 'api-test-'))
const port = 20000 + Math.floor(Math.random() * 20000)
const env = {
  ...process.env,
  PORT: String(port),
  DATABASE_URL: `file:${join(dir, 'app.db')}`,
  MAIL_FILE: join(dir, 'mail.jsonl'),
  AUTH_SECRET: 'test-secret-test-secret-test-secret',
  ADMIN_EMAIL: 'admin@example.com',
  BOOTSTRAP_INVITE: 'bootstrap-code',
  BLOCKED_DOMAINS: 'blocked.test, Other.test',
}
let server: ChildProcess

before(async () => {
  execSync('npm run db:push', { env, stdio: 'pipe' })
  server = spawn('npm', ['start'], { env, stdio: ['ignore', 'pipe', 'inherit'], detached: true })
  await new Promise<void>((resolve) => server.stdout!.on('data', (d) => String(d).includes('Listening') && resolve()))
})
after(() => {
  process.kill(-server.pid!) // npm and the server it started
  rmSync(dir, { recursive: true, force: true })
})

async function client() {
  const jar = new Map<string, string>()
  let csrf = ''
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`http://localhost:${port}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf,
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';')
      const i = pair.indexOf('=')
      const value = decodeURIComponent(pair.slice(i + 1))
      if (value) jar.set(pair.slice(0, i), value)
      else jar.delete(pair.slice(0, i))
    }
    return { status: res.status, body: (await res.json()) as any }
  }
  csrf = (await call('GET', '/auth/csrf-token')).body.token
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', path, body, headers),
  }
}

function totp(secret: string, offset = 0): string {
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offset))
  const mac = createHmac('sha1', key).update(counter).digest()
  const at = mac[19]! & 15
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0')
}

const password = 'correct horse battery'
const login = async (email: string, pw = password) => {
  const c = await client()
  return { c, res: await c.post('/auth/login', { email, password: pw }) }
}

let admin: Awaited<ReturnType<typeof client>>
const invite = async () => (await admin.post('/invites')).body.code as string

test('CSRF, input validation, bootstrap invite', async () => {
  admin = await client()
  const body = { email: 'admin@example.com', password, inviteCode: 'bootstrap-code' }
  assert.equal((await admin.post('/auth/signup', body, { 'x-csrf-token': 'x.y' })).status, 403)
  assert.equal((await admin.post('/auth/signup', '{bad')).status, 400)
  assert.equal((await admin.post('/auth/signup', { ...body, password: 'short' })).status, 400)
  assert.equal((await admin.post('/auth/signup', { ...body, email: 'nope' })).status, 400)
  assert.equal((await admin.post('/auth/signup', { ...body, email: 'eve@example.com' })).status, 403)
  const res = await admin.post('/auth/signup', body)
  assert.equal(res.status, 201)
  assert.equal(res.body.user.email, 'admin@example.com')
  assert.equal((await admin.get('/auth/session')).status, 200)
})

test('invites: admin only, single use, blocked domains, taken email', async () => {
  assert.equal((await (await client()).post('/invites')).status, 401)
  const code = await invite()
  const bob = await client()
  for (const email of ['b@blocked.test', 'b@OTHER.TEST', 'b@sub.blocked.test']) {
    assert.equal((await bob.post('/auth/signup', { email, password, inviteCode: code })).status, 403)
  }
  assert.equal((await bob.post('/auth/signup', { email: 'ADMIN@example.com', password, inviteCode: code })).status, 409)
  assert.equal((await bob.post('/auth/signup', { email: 'bob@example.com', password, inviteCode: code })).status, 201)
  assert.equal((await bob.post('/invites')).status, 403)
  const other = await client()
  assert.equal((await other.post('/auth/signup', { email: 'c@example.com', password, inviteCode: code })).status, 403)

  const raced = await invite()
  const statuses = await Promise.all(
    ['r1', 'r2', 'r3'].map(async (n) =>
      (await (await client()).post('/auth/signup', { email: `${n}@example.com`, password, inviteCode: raced })).status),
  )
  assert.deepEqual(statuses.sort(), [201, 403, 403])
})

test('sessions: list, revoke own only, logout', async () => {
  const first = await login('bob@example.com')
  const second = await login('bob@example.com')
  assert.equal(first.res.status, 200)
  const list = (await second.c.get('/auth/sessions')).body.sessions
  assert.ok(list.length >= 2 && list.every((s: any) => s.id && s.createdAt))
  const adminId = (await admin.get('/auth/sessions')).body.sessions[0].id
  assert.equal((await second.c.post('/auth/sessions/revoke', { sessionId: adminId })).status, 200)
  assert.equal((await admin.get('/auth/session')).status, 200)
  for (const s of list) await second.c.post('/auth/sessions/revoke', { sessionId: s.id })
  assert.equal((await first.c.get('/auth/session')).status, 401)
  assert.equal((await second.c.get('/auth/session')).status, 401)
  const third = await login('bob@example.com')
  assert.equal((await third.c.post('/auth/logout')).status, 200)
  assert.equal((await third.c.get('/auth/session')).status, 401)
})

test('two-factor: TOTP, replay, backup codes, guess limit', async () => {
  const before = await login('bob@example.com')
  const { c } = await login('bob@example.com')
  const setup = await c.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.match(setup.body.secret, /^[A-Z2-7]{32}$/)
  assert.equal((await before.c.get('/auth/session')).status, 401)

  const a = await login('bob@example.com')
  assert.deepEqual(a.res.body, { requiresTotp: true })
  assert.equal((await a.c.get('/auth/session')).status, 401)
  const code = totp(setup.body.secret)
  assert.equal((await a.c.post('/auth/totp/verify', { code })).status, 200)
  assert.equal((await a.c.get('/auth/session')).status, 200)

  const b = await login('bob@example.com')
  assert.equal((await b.c.post('/auth/totp/verify', { code })).status, 401)
  const backup = setup.body.backupCodes[0]
  assert.equal((await b.c.post('/auth/totp/backup', { code: backup })).status, 200)
  const d = await login('bob@example.com')
  assert.equal((await d.c.post('/auth/totp/backup', { code: backup })).status, 401)
  for (let i = 0; i < 4; i++) await d.c.post('/auth/totp/backup', { code: 'WRONG' })
  const e = await login('bob@example.com')
  assert.equal((await e.c.post('/auth/totp/backup', { code: setup.body.backupCodes[1] })).status, 429)
})

test('password reset: no enumeration, single use, logs out everywhere', async () => {
  const code = await invite()
  const carol = await client()
  await carol.post('/auth/signup', { email: 'carol@example.com', password, inviteCode: code })
  const anon = await client()
  assert.equal((await anon.post('/auth/password-reset/request', { email: 'nobody@example.com' })).status, 200)
  assert.equal((await anon.post('/auth/password-reset/request', { email: 'carol@example.com' })).status, 200)
  await sleep(50)
  const mails = readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(mails.length, 1)
  const token = /token=([\w-]+)/.exec(mails[0].text)![1]
  const fresh = 'a whole new password'
  assert.equal((await anon.post('/auth/password-reset/confirm', { token: 'bogus', password: fresh })).status, 400)
  const results = await Promise.all(
    [0, 1].map(async () => (await anon.post('/auth/password-reset/confirm', { token, password: fresh })).status),
  )
  assert.deepEqual(results.sort(), [200, 400])
  assert.equal((await carol.get('/auth/session')).status, 401)
  assert.equal((await login('carol@example.com')).res.status, 401)
  assert.equal((await login('carol@example.com', fresh)).res.status, 200)
})

test('login throttling', async () => {
  const c = await client()
  const statuses: number[] = []
  for (let i = 0; i < 11; i++) {
    statuses.push((await c.post('/auth/login', { email: 'x@example.com', password: 'wrong-password' })).status)
  }
  assert.deepEqual(statuses, [...Array(10).fill(401), 429])
})
