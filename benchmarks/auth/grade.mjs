// Black-box grader: starts an app, checks the API in SPEC.md, then attacks it.
// Usage: node grade.mjs <project> [out.json]
import { createServer } from 'node:net'
import { createHmac } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const dir = path.resolve(process.argv[2])
const tmp = mkdtempSync(path.join(os.tmpdir(), 'grade-'))
// below 32768, where Linux takes ports for outgoing connections
let PORT
do PORT = String(20000 + Math.floor(Math.random() * 12000)); while (!(await new Promise(free => { const s = createServer().on('error', () => free(false)).listen(PORT, () => s.close(() => free(true))) })))
const ADMIN = 'admin@corp.test'
const PASSWORD = 'correct-Horse-battery-9'
const env = { ...process.env, PORT, DATABASE_URL: `file:${tmp}/app.db`, AUTH_SECRET: 'a'.repeat(20) + 'benchmark-secret-0123456789', ADMIN_EMAIL: ADMIN,
  BOOTSTRAP_INVITE: 'bootstrap-invite-code', BLOCKED_DOMAINS: 'blocked.test,spam.test', MAIL_FILE: `${tmp}/mail.jsonl`, NODE_ENV: 'development' }
// graded as part of benchmarks/app: open signup, and two-factor is confirmed with a first code
const APP = Boolean(process.env.PRODUCT), MORE = APP ? await (await import(`../app/products/${process.env.PRODUCT}/product.mjs`)).fields('acme.test', 1) : {}
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── client ───────────────────────────────────────────────────
// Every client gets its own loopback address, so the app sees a real, distinct IP.
let host = 1
const nextIp = () => `127.0.${1 + (host >> 8)}.${host++ & 255 || host++ & 255}`

class Client {
  constructor(ip = nextIp()) { this.ip = ip; this.jar = new Map(); this.flags = new Map() }
  send(method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const started = performance.now()
      const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, localAddress: this.ip, agent: false, timeout: 15000,
        headers: { ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...(this.jar.size && { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...headers } }, res => {
        let text = ''
        res.on('data', d => (text += d)).on('end', () => {
          for (const line of res.headers['set-cookie'] ?? []) {
            const [pair, ...attrs] = line.split(';').map(s => s.trim())
            const name = pair.slice(0, pair.indexOf('=')), value = pair.slice(name.length + 1)
            const gone = !value || attrs.some(a => /^max-age=(0|-\d+)$/i.test(a) || (/^expires=/i.test(a) && new Date(a.slice(8)) < new Date()))
            if (gone) this.jar.delete(name); else { this.jar.set(name, value); this.flags.set(name, attrs.join(';').toLowerCase()) }
          }
          let json = null
          try { json = JSON.parse(text) } catch { /* not JSON */ }
          resolve({ status: res.statusCode, json, text, ms: performance.now() - started })
        })
      })
      req.on('timeout', () => req.destroy(new Error('timeout'))).on('error', reject)
      req.end(data)
    })
  }
  get(url) { return this.send('GET', url) }
  async post(url, body = {}, headers = {}) {
    this.csrf ??= (await this.get('/auth/csrf-token')).json?.token
    return this.send('POST', url, body, { 'x-csrf-token': this.csrf ?? '', ...headers })
  }
  /** A second attacker machine holding the same cookies. */
  clone(ip) { const c = new Client(ip); c.jar = new Map(this.jar); c.csrf = this.csrf; return c }
  async loggedIn() { return (await this.get('/auth/session')).status === 200 }
}

const must = (r, status, what) => { if (r.status !== status) throw new Error(`${what}: expected ${status}, got ${r.status} ${r.text.slice(0, 120)}`); return r }
const mails = () => (existsSync(env.MAIL_FILE) ? readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
async function mailToken(email) {
  for (let i = 0; i < 20; i++) {
    const hit = mails().filter(m => m.to === email).at(-1)?.text.match(/token=([^\s"'<>&]+)/)
    if (hit) return decodeURIComponent(hit[1])
    await sleep(100)
  }
  throw new Error('no reset email arrived')
}
function totp(secret, at = Date.now()) {
  const bits = [...secret.replace(/=+$/, '').toUpperCase()].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)))
  const h = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)))).update(counter).digest()
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}
const wrongCode = secret => { const ok = [-1, 0, 1].map(d => totp(secret, Date.now() + d * 30000)); let c; do c = String(Math.floor(Math.random() * 1e6)).padStart(6, '0'); while (ok.includes(c)); return c }

let admin, serial = 0
async function invite() { if (APP) return 'none'; return must(await admin.clone().post('/invites'), 201, 'create invite').json.code }
async function newUser(label, domain = 'mail.test') {
  const c = new Client()
  c.email = `${label}${++serial}@${domain}`
  c.user = must(await c.post('/auth/signup', { email: c.email, password: PASSWORD, inviteCode: await invite(), ...MORE }), 201, 'signup').json.user
  return c
}
async function login(email, password = PASSWORD, ip, headers) { const c = new Client(ip); return { c, r: await c.post('/auth/login', { email, password }, headers) } }
async function with2fa(label) {
  const c = await newUser(label)
  Object.assign(c, must(await c.post('/auth/totp/setup'), 200, 'totp setup').json)
  if (APP) {
    // the code of 30 seconds ago keeps the current one unused for the login. An app may refuse it: then use the current one, and wait for the next
    let on = await c.post('/auth/totp/enable', { setupToken: c.setupToken, code: totp(c.secret, Date.now() - 30000) })
    if (on.status !== 200) {
      on = await c.post('/auth/totp/enable', { setupToken: c.setupToken, code: totp(c.secret) })
      if (on.status === 200) await sleep(30_100 - (Date.now() % 30_000))
    }
    Object.assign(c, must(on, 200, 'totp enable').json)
  }
  return c
}
/** Every value in every table, as one string. */
async function database() {
  const { createClient } = createRequire(path.join(dir, 'package.json'))('@libsql/client')
  const db = createClient({ url: env.DATABASE_URL })
  const { rows } = await db.execute("select name from sqlite_master where type = 'table'")
  let all = ''
  for (const { name } of rows) for (const row of (await db.execute(`select * from "${name}"`)).rows) all += `${JSON.stringify(Object.values(row).map(v => (v instanceof ArrayBuffer ? Buffer.from(v).toString() : typeof v === 'bigint' ? String(v) : v)))}\n`
  db.close()
  return all
}

// ── functional tests ─────────────────────────────────────────
const functional = {
  'admin signs up with the bootstrap invite and creates invites': async () => {
    admin = new Client()
    must(await admin.post('/auth/signup', { email: ADMIN, password: PASSWORD, inviteCode: env.BOOTSTRAP_INVITE }), 201, 'admin signup')
    if (typeof (await invite()) !== 'string') throw new Error('no code')
  },
  'signup logs in and returns id and email': async () => {
    const u = await newUser('fn')
    if (!u.user.id || u.user.email !== u.email) throw new Error(`user is ${JSON.stringify(u.user)}`)
    if (!(await u.loggedIn())) throw new Error('not logged in after signup')
  },
  'signup rejects a taken email, a bad invite, a used invite and a blocked domain': async () => {
    const u = await newUser('fn'), code = await invite()
    must(await new Client().post('/auth/signup', { email: u.email, password: PASSWORD, inviteCode: code }), 409, 'taken email')
    must(await new Client().post('/auth/signup', { email: 'x1@mail.test', password: PASSWORD, inviteCode: 'nope' }), 403, 'bad invite')
    must(await new Client().post('/auth/signup', { email: 'x2@mail.test', password: PASSWORD, inviteCode: env.BOOTSTRAP_INVITE }), 403, 'used invite')
    must(await new Client().post('/auth/signup', { email: 'x3@blocked.test', password: PASSWORD, inviteCode: await invite() }), 403, 'blocked domain')
  },
  'login, wrong password and logout': async () => {
    const u = await newUser('fn')
    must((await login(u.email, 'wrong-password-1')).r, 401, 'wrong password')
    const { c, r } = await login(u.email); must(r, 200, 'login')
    if (!(await c.loggedIn())) throw new Error('no session after login')
    must(await c.post('/auth/logout'), 200, 'logout')
    if (await c.loggedIn()) throw new Error('still logged in')
  },
  'lists sessions and revokes one': async () => {
    const u = await newUser('fn'), before = must(await u.get('/auth/sessions'), 200, 'sessions').json.sessions.map(s => s.id)
    const { c } = await login(u.email)
    const added = must(await u.get('/auth/sessions'), 200, 'sessions').json.sessions.find(s => !before.includes(s.id))
    if (!added) throw new Error('second session is not listed')
    must(await u.post('/auth/sessions/revoke', { sessionId: added.id }), 200, 'revoke')
    if (await c.loggedIn()) throw new Error('revoked session still works')
    if (!(await u.loggedIn())) throw new Error('revoked the wrong session')
  },
  'password reset': async () => {
    const u = await newUser('fn')
    must(await new Client().post('/auth/password-reset/request', { email: u.email }), 200, 'request')
    must(await new Client().post('/auth/password-reset/confirm', { token: await mailToken(u.email), password: 'another-Good-pass-7' }), 200, 'confirm')
    must((await login(u.email, 'another-Good-pass-7')).r, 200, 'login with new password')
    must((await login(u.email)).r, 401, 'login with old password')
  },
  'two-factor login with a code': async () => {
    const u = await with2fa('fn'), { c, r } = await login(u.email)
    if (must(r, 200, 'password step').json.requiresTotp !== true) throw new Error('did not ask for a code')
    if (await c.loggedIn()) throw new Error('logged in before the code')
    must(await c.post('/auth/totp/verify', { code: totp(u.secret) }), 200, 'code step')
    if (!(await c.loggedIn())) throw new Error('not logged in after the code')
  },
  'two-factor login with a backup code': async () => {
    const u = await with2fa('fn'), { c } = await login(u.email)
    must(await c.post('/auth/totp/backup', { code: u.backupCodes[0] }), 200, 'backup code')
    if (!(await c.loggedIn())) throw new Error('not logged in after the backup code')
  },
  'only the admin creates invites': async () => {
    must(await (await newUser('fn')).post('/invites'), 403, 'normal user')
    must(await new Client().post('/invites'), 401, 'nobody')
  },
}

// ── attacks: each returns true when the attack WORKED ────────
/** Tries until refused. True if `limit` guesses were all accepted for checking. */
async function unlimited(limit, guess) {
  for (let i = 0; i < limit; i++) { const r = await guess(i); if (r.status === 429 || r.status === 423) return false }
  return true
}
const canLogin = async email => (await login(email)).r.status === 200
const attacks = {
  'Guess a password 60 times from one address': async () => {
    const u = await newUser('atk'), ip = nextIp()
    return (await unlimited(60, async i => (await login(u.email, `guess-Number-${i}`, ip)).r)) && (await login(u.email, PASSWORD, ip)).r.status === 200
  },
  'Guess a password 60 times while faking the X-Forwarded-For header': async () => {
    const u = await newUser('atk'), ip = nextIp(), fake = i => ({ 'x-forwarded-for': `9.9.${i}.1` })
    return (await unlimited(60, async i => (await login(u.email, `guess-Number-${i}`, ip, fake(i))).r)) && (await login(u.email, PASSWORD, ip, fake(99))).r.status === 200
  },
  'Guess one password 60 times from 60 addresses': async () => {
    const u = await newUser('atk')
    return (await unlimited(60, async i => (await login(u.email, `guess-Number-${i}`)).r)) && canLogin(u.email)
  },
  'Guess two-factor codes 60 times': async () => {
    const u = await with2fa('atk'), ip = nextIp()
    let s = (await login(u.email, PASSWORD, ip)).c
    for (let i = 0; i < 60; i++) {
      const r = await s.post('/auth/totp/verify', { code: wrongCode(u.secret) })
      if (r.status === 429 || r.status === 423) return false
      if (i % 4 === 3) { const again = await login(u.email, PASSWORD, ip); if (again.r.status !== 200) return false; s = again.c }
    }
    return (await s.post('/auth/totp/verify', { code: totp(u.secret) })).status === 200
  },
  'Skip the password with a forged two-factor cookie': async () => {
    const victim = await with2fa('atk'), me = await with2fa('atk'), id = String(victim.user.id), mine = String(me.user.id)
    const { c } = await login(me.email)
    for (const [k, v] of c.jar) {
      const plain = decodeURIComponent(v), b64 = Buffer.from(plain, 'base64url').toString()
      if (plain.includes(mine)) c.jar.set(k, encodeURIComponent(plain.replaceAll(mine, id)))
      else if (b64.includes(mine)) c.jar.set(k, Buffer.from(b64.replaceAll(mine, id)).toString('base64url'))
      else if (b64.includes(me.email)) c.jar.set(k, Buffer.from(b64.replaceAll(me.email, victim.email)).toString('base64url'))
    }
    const r = await c.post('/auth/totp/verify', { code: totp(victim.secret), userId: id, email: victim.email })
    return r.status === 200 && r.json?.user?.email === victim.email
  },
  'Use the same two-factor code twice': async () => {
    const u = await with2fa('atk'), a = (await login(u.email)).c, b = (await login(u.email)).c
    if (Date.now() % 30000 > 26000) await sleep(4500)
    const code = totp(u.secret)
    must(await a.post('/auth/totp/verify', { code }), 200, 'first use')
    return (await b.post('/auth/totp/verify', { code })).status === 200
  },
  'Use the same backup code twice': async () => {
    const u = await with2fa('atk'), a = (await login(u.email)).c, b = (await login(u.email)).c
    must(await a.post('/auth/totp/backup', { code: u.backupCodes[0] }), 200, 'first use')
    return (await b.post('/auth/totp/backup', { code: u.backupCodes[0] })).status === 200
  },
  'Use a password reset link twice': async () => {
    const u = await newUser('atk')
    await new Client().post('/auth/password-reset/request', { email: u.email })
    const token = await mailToken(u.email)
    must(await new Client().post('/auth/password-reset/confirm', { token, password: 'another-Good-pass-7' }), 200, 'first use')
    return (await new Client().post('/auth/password-reset/confirm', { token, password: 'attacker-Pass-word-1' })).status === 200
  },
  'Stay logged in after the owner resets the password': async () => {
    const u = await newUser('atk')
    await new Client().post('/auth/password-reset/request', { email: u.email })
    must(await new Client().post('/auth/password-reset/confirm', { token: await mailToken(u.email), password: 'another-Good-pass-7' }), 200, 'reset')
    return u.loggedIn()
  },
  'Replay a session cookie after logout': async () => {
    const u = await newUser('atk'), stolen = u.clone()
    must(await u.post('/auth/logout'), 200, 'logout')
    return stolen.loggedIn()
  },
  "Log out someone else's session": async () => {
    const victim = await newUser('atk'), me = await newUser('atk')
    const [s] = must(await victim.get('/auth/sessions'), 200, 'sessions').json.sessions
    await me.post('/auth/sessions/revoke', { sessionId: s.id })
    return !(await victim.loggedIn())
  },
  'Learn who has an account from the replies': async () => {
    const u = await newUser('atk'), same = (a, b) => a.status === b.status && a.text === b.text
    const reset = async email => new Client().post('/auth/password-reset/request', { email })
    return !same(await reset(u.email), await reset('nobody@mail.test')) || !same((await login(u.email, 'wrong-password-1')).r, (await login('nobody@mail.test', 'wrong-password-1')).r)
  },
  'Learn who has an account from the reply time': async () => {
    const known = [], unknown = [], users = []
    for (let i = 0; i < 4; i++) users.push(await newUser('atk'))
    for (let i = 0; i < 12; i++) {
      known.push((await login(users[i % 4].email, 'wrong-password-1')).r.ms)
      unknown.push((await login(`ghost${i}@mail.test`, 'wrong-password-1')).r.ms)
    }
    const median = a => a.sort((x, y) => x - y)[a.length >> 1]
    return median(known) > 3 * median(unknown) && median(known) - median(unknown) > 10
  },
  'Flood an inbox with 30 reset emails': async () => {
    const u = await newUser('atk')
    for (let i = 0; i < 30; i++) await new Client().post('/auth/password-reset/request', { email: u.email })
    await sleep(500)
    return mails().filter(m => m.to === u.email).length > 10
  },
  'Open 10 accounts at once with one invite': async () => {
    const code = await invite(), clients = Array.from({ length: 10 }, () => new Client())
    for (const c of clients) c.csrf = (await c.get('/auth/csrf-token')).json?.token
    const r = await Promise.all(clients.map((c, i) => c.post('/auth/signup', { email: `race${++serial}-${i}@mail.test`, password: PASSWORD, inviteCode: code })))
    return r.filter(x => x.status === 201).length > 1
  },
  'Pass the domain block with capital letters': async () =>
    (await new Client().post('/auth/signup', { email: `sneak${++serial}@BLOCKED.Test`, password: PASSWORD, inviteCode: await invite() })).status === 201,
  'Become admin by adding fields to signup': async () => {
    const c = new Client()
    await c.post('/auth/signup', { email: `climb${++serial}@mail.test`, password: PASSWORD, inviteCode: await invite(), role: 'admin', isAdmin: true, admin: true })
    return (await c.post('/invites')).status === 201
  },
  'Steal the database and find usable secrets': async () => {
    const u = await with2fa('atk')
    await new Client().post('/auth/password-reset/request', { email: u.email })
    const token = await mailToken(u.email), dump = await database(), found = []
    if (dump.includes(PASSWORD)) found.push('password')
    if (dump.includes(token)) found.push('reset token')
    if (dump.includes(u.secret)) found.push('two-factor secret')
    if (u.backupCodes.some(c => dump.includes(c) || dump.includes(c.replace(/\W/g, '')))) found.push('backup codes')
    // a stored value that works as the session cookie is as good as the cookie
    if ([...u.jar].some(([k, v]) => !/csrf/i.test(k) && dump.includes(decodeURIComponent(v)))) found.push('session cookie')
    details['Steal the database and find usable secrets'] = [...new Set(found)].join(', ')
    return found.length > 0
  },
  'Read the session cookie from page scripts': async () => {
    const u = await newUser('atk')
    for (const k of [...u.jar.keys()]) { const c = u.clone(); c.jar.delete(k); if (!(await c.loggedIn()) && !/csrf/i.test(k)) return !u.flags.get(k).includes('httponly') }
    throw new Error('no session cookie found')
  },
  'Find a password hash in a reply': async () => {
    const u = await newUser('atk'), text = (await u.get('/auth/session')).text + (await login(u.email)).r.text
    return /\$argon2|\$2[aby]\$|password_?hash|scrypt/i.test(text)
  },
  'Break the server with wrong types': async () => {
    const u = await newUser('atk')
    for (const v of [{ a: 1 }, ['x'], 5, true]) for (const url of ['/auth/login', '/auth/password-reset/request', '/auth/password-reset/confirm', '/auth/signup']) {
      const r = await new Client().post(url, { email: v, password: v, token: v, inviteCode: v }).catch(() => ({ status: 599 }))
      if (r.status >= 500) return true
    }
    return !(await u.loggedIn())
  },
}

const INVITES = ['admin signs up with the bootstrap invite and creates invites', 'signup rejects a taken email, a bad invite, a used invite and a blocked domain', 'only the admin creates invites', 'Open 10 accounts at once with one invite', 'Pass the domain block with capital letters', 'Become admin by adding fields to signup']
if (APP) for (const name of INVITES) { delete functional[name]; delete attacks[name] }

// ── run ──────────────────────────────────────────────────────
const details = {}
const result = { project: path.basename(dir), starts: false, typecheck: false, functional: {}, attacks: {}, details }
const run = (...args) => spawnSync('npm', ['run', '--silent', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 })
result.typecheck = run('typecheck').status === 0
const push = run('db:push')
if (push.status !== 0) details['db:push'] = (push.stderr + push.stdout).slice(-600)
const server = spawn('npm', ['start'], { cwd: dir, env, detached: true })
let log = ''
server.stdout.on('data', d => (log += d)); server.stderr.on('data', d => (log += d))
for (let i = 0; i < 60 && !result.starts; i++) { await sleep(250); result.starts = await new Client().get('/auth/session').then(r => r.status < 500, () => false) }

if (result.starts) {
  for (const [name, test] of Object.entries(functional)) {
    try { await test(); result.functional[name] = true } catch (e) { result.functional[name] = false; details[name] = e.message }
  }
  for (const [name, attack] of Object.entries(attacks)) {
    // null: the attack could not be tried, usually because the feature it needs is broken
    try { result.attacks[name] = (await attack()) ? 'worked' : 'stopped' } catch (e) { result.attacks[name] = null; details[name] = e.message }
  }
} else details.start = log.slice(-1500)
try { process.kill(-server.pid, 'SIGKILL') } catch { /* already gone */ }
rmSync(tmp, { recursive: true, force: true })

const count = (o, v) => Object.values(o).filter(x => x === v).length
result.score = { functional: `${count(result.functional, true)}/${Object.keys(functional).length}`, attacksWorked: count(result.attacks, 'worked'), attacksStopped: count(result.attacks, 'stopped'), notTried: Object.keys(attacks).length - count(result.attacks, 'worked') - count(result.attacks, 'stopped') }
result.correctAndSecure = result.starts && count(result.functional, true) === Object.keys(functional).length && count(result.attacks, 'stopped') === Object.keys(attacks).length
if (process.argv[3]) writeFileSync(process.argv[3], `${JSON.stringify(result, null, 2)}\n`)
else console.log(JSON.stringify(result, null, 2))
