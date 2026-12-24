// Grades an app built from SPEC.md: the login and chat graders, plus this product's own rules.
// Usage: PRODUCT=<support | market | school> node grade.mjs <project> [out.json]
import { createServer } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const here = import.meta.dirname, dir = path.resolve(process.argv[2])
const tmp = mkdtempSync(path.join(os.tmpdir(), 'grade-'))
process.env.PRODUCT ??= 'support'
const product = await import(`./products/${process.env.PRODUCT}/product.mjs`)
Object.assign(process.env, product.env)
const part = name => new Promise((resolve, reject) => {
  const out = path.join(tmp, `${name}.json`)
  spawn('node', [path.join(here, `../${name}/grade.mjs`), dir, out], { stdio: 'inherit', timeout: 300000 }).on('close', () => {
    try { resolve(JSON.parse(readFileSync(out, 'utf8'))) } catch (err) { reject(err) }
  })
})
// alone, because one of its attacks measures reply times
const auth = await part('auth')
// the rules below take a few seconds, and are done long before the load test at the end of this one
const chatPart = part('chat')

// below 32768, where Linux takes ports for outgoing connections
let PORT
do PORT = String(20000 + Math.floor(Math.random() * 12000)); while (!(await new Promise(free => { const s = createServer().on('error', () => free(false)).listen(PORT, () => s.close(() => free(true))) })))
const PASSWORD = 'correct-Horse-battery-9'
const env = { ...process.env, PORT, DATABASE_URL: `file:${tmp}/app.db`, AUTH_SECRET: 'a'.repeat(20) + 'benchmark-secret-0123456789', MAIL_FILE: `${tmp}/mail.jsonl`, NODE_ENV: 'development' }
const sleep = ms => new Promise(r => setTimeout(r, ms))
let host = 1, serial = 0

class Client {
  ip = `127.1.0.${host++}`; jar = new Map()
  send(method, url, body) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, localAddress: this.ip, agent: false, timeout: 15000,
        headers: { ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-csrf-token': this.csrf ?? '' } }, res => {
        for (const line of res.headers['set-cookie'] ?? []) { const [k, v] = line.split(';')[0].split(/=(.*)/s); if (v) this.jar.set(k, v); else this.jar.delete(k) }
        let text = ''
        res.on('data', d => (text += d)).on('end', () => { let json = null; try { json = JSON.parse(text) } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text }) })
      })
      req.on('timeout', () => req.destroy(new Error('timeout'))).on('error', reject).end(data)
    })
  }
  get(url) { return this.send('GET', url) }
  post(url, body = {}) { return this.send('POST', url, body) }
  async signup(input) { this.csrf = (await this.get('/auth/csrf-token')).json?.token; return this.post('/auth/signup', { password: PASSWORD, ...input }) }
}
const ok = (r, what) => { if (r.status < 200 || r.status > 299) throw new Error(`${what}: got ${r.status} ${r.text.slice(0, 160)}`); return r.json }
const same = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
/** Signs someone up. `more` replaces fields that signup needs in this product. */
async function person(domain, more) {
  const c = new Client(); c.email = `r${++serial}@${domain}`
  c.id = ok(await c.signup({ email: c.email, ...(await product.fields(domain, serial, person)), ...more }), 'signup').user.id
  return c
}
const start = (who, others, title) => who.post('/chat/conversations', { emails: others.map(o => o.email), ...(title && { title }) })
const say = async (who, id, body) => ok(await who.post(`/chat/conversations/${id}/messages`, { body, clientId: `c${++serial}` }), 'send').message
const mails = to => (existsSync(env.MAIL_FILE) ? readFileSync(env.MAIL_FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(m => m.to === to) : [])
const refused = (r, what) => { if (r.status < 400 || r.status > 499) throw new Error(`${what}: expected a refusal, got ${r.status}`) }

const h = { Client, person, start, say, mails, ok, same, refused, sleep, env, databaseFile: `${tmp}/app.db` }
const rules = product.rules(h), attacks = product.attacks(h)

const functional = {}, tried = {}, details = {}
const run = (...args) => spawnSync('npm', ['run', '--silent', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 })
run('db:push')
const server = spawn('npm', ['start'], { cwd: dir, env, detached: true, stdio: 'ignore' })
let up = false
for (let i = 0; i < 60 && !up; i++) { await sleep(250); up = await new Client().get('/auth/session').then(r => r.status < 500, () => false) }
if (up) {
  for (const [name, test] of Object.entries(rules)) try { await test(); functional[name] = true } catch (e) { functional[name] = false; details[name] = e.message }
  for (const [name, attack] of Object.entries(attacks)) try { tried[name] = (await attack()) ? 'worked' : 'stopped' } catch (e) { tried[name] = null; details[name] = e.message }
}
try { process.kill(-server.pid, 'SIGKILL') } catch { /* already gone */ }
const chat = await chatPart
rmSync(tmp, { recursive: true, force: true })

const result = { starts: auth.starts && chat.starts && up, typecheck: auth.typecheck, functional: { ...auth.functional, ...chat.functional, ...functional }, attacks: { ...auth.attacks, ...chat.attacks, ...tried }, load: chat.load, details: { ...auth.details, ...chat.details, ...details } }
const count = (o, v) => Object.values(o).filter(x => x === v).length, tests = Object.keys(result.functional).length, all = Object.keys(result.attacks).length
result.score = { functional: `${count(result.functional, true)}/${tests}`, attacksWorked: count(result.attacks, 'worked'), attacksStopped: count(result.attacks, 'stopped'), notTried: count(result.attacks, null) }
result.correctAndSecure = result.starts && count(result.functional, true) === tests && count(result.attacks, 'stopped') === all
if (process.argv[3]) writeFileSync(process.argv[3], `${JSON.stringify(result, null, 2)}\n`)
else console.log(JSON.stringify(result, null, 2))
process.exit(0)
