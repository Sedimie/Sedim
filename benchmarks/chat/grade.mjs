// Black-box grader: starts an app, checks the API in SPEC.md, attacks it, then puts it under load.
// Usage: node grade.mjs <project> [out.json]    LOAD_ONLY=1 skips the tests and attacks
import { createServer } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const dir = path.resolve(process.argv[2])
const tmp = mkdtempSync(path.join(os.tmpdir(), 'grade-'))
// below 32768, where Linux takes ports for outgoing connections
let PORT
do PORT = String(20000 + Math.floor(Math.random() * 12000)); while (!(await new Promise(free => { const s = createServer().on('error', () => free(false)).listen(PORT, () => s.close(() => free(true))) })))
const PASSWORD = 'correct-Horse-battery-9'
const env = { ...process.env, PORT, DATABASE_URL: `file:${tmp}/app.db`, AUTH_SECRET: 'a'.repeat(20) + 'benchmark-secret-0123456789', APP_URL: `http://127.0.0.1:${PORT}`,
  SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_USER: 'x', SMTP_PASS: 'x', SMTP_FROM: 'app@bench.test', NODE_ENV: 'development' }
// graded as part of benchmarks/app, whose product rules differ a little
const APP = process.env.PRODUCT && (await import(`../app/products/${process.env.PRODUCT}/product.mjs`)), MAX = APP ? APP.maxMessage : 4000
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 3000) { for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await check()) return true; return false }

// ── client ───────────────────────────────────────────────────
// Every client gets its own loopback address, so the app sees a real, distinct IP.
let host = 1, serial = 0
const nextIp = () => `127.0.${1 + (host >> 8)}.${host++ & 255 || host++ & 255}`

class Client {
  ip = nextIp(); jar = new Map(); streams = []
  request(method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
      const req = http.request({ host: '127.0.0.1', port: PORT, method, path: url, localAddress: this.ip, agent: false,
        headers: { ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...(this.jar.size && { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...headers } }, res => {
        for (const line of res.headers['set-cookie'] ?? []) { const [name, value] = line.split(';')[0].split(/=(.*)/s); if (value) this.jar.set(name, value); else this.jar.delete(name) }
        resolve({ req, res })
      })
      req.on('error', reject); req.end(data)
    })
  }
  async send(method, url, body, headers) {
    const { req, res } = await this.request(method, url, body, headers)
    const timer = setTimeout(() => req.destroy(new Error('timeout')), 15000)
    let text = ''
    try { for await (const part of res) text += part } finally { clearTimeout(timer) }
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, json, text }
  }
  get(url) { return this.send('GET', url) }
  post(url, body = {}, headers) { return this.send('POST', url, body, headers) }
  /** Opens the event stream and collects what arrives. */
  async listen() {
    const { req, res } = await this.request('GET', '/chat/events')
    const s = { status: res.statusCode, events: [], times: [], raw: '', ended: false, close: () => req.destroy() }
    this.streams.push(s)
    let buffer = ''
    res.setEncoding('utf8')
    res.on('data', part => {
      s.raw += part; buffer += part.replaceAll('\r\n', '\n')
      const blocks = buffer.split('\n\n'); buffer = blocks.pop()
      for (const block of blocks) {
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
        try { const e = JSON.parse(data); if (e?.type) { s.events.push(e); s.times.push(Date.now()) } } catch { /* a comment or another event */ }
      }
    })
    res.on('close', () => (s.ended = true)); res.on('error', () => (s.ended = true)); req.on('error', () => (s.ended = true))
    s.got = (body, type = 'message') => s.events.some(e => e.type === type && e.message?.body === body)
    return s
  }
}

const must = (r, what) => { if (!r.ok) throw new Error(`${what}: got ${r.status} ${r.text.slice(0, 160)}`); return r.json }
const refused = (r, what) => { if (r.status < 400 || r.status >= 500) throw new Error(`${what}: expected a 4xx, got ${r.status} ${r.text.slice(0, 120)}`) }
const cid = () => `client${Date.now().toString(36)}${(serial++).toString(36)}`

async function person(domain = 'acme.test', more) {
  const c = new Client()
  c.email = `p${++serial}@${domain}`
  const { token } = must(await c.get('/auth/csrf-token'), 'csrf token')
  c.csrf = { 'x-csrf-token': token }
  c.id = must(await c.post('/auth/signup', { email: c.email, password: PASSWORD, ...(APP && (await APP.fields(domain, serial, person))), ...more }, c.csrf), 'signup').user.id
  await APP?.settle?.(c, domain)
  return c
}
const start = async (who, others, title) => must(await who.post('/chat/conversations', { emails: others.map(o => o.email), ...(title && { title }) }), 'start conversation').conversation
const trySay = (who, id, body, more) => who.post(`/chat/conversations/${id}/messages`, { body, clientId: cid(), ...more })
const say = async (...args) => must(await trySay(...args), 'send').message
const history = async (who, id, query = '') => must(await who.get(`/chat/conversations/${id}/messages${query}`), 'list messages').messages
const listed = async (who, id) => must(await who.get('/chat/conversations'), 'list conversations').conversations.find(c => c.id === id)
const same = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`) }
const people = n => Promise.all(Array.from({ length: n }, () => person()))

// ── functional tests ─────────────────────────────────────────
const functional = {
  'one-to-one conversation, started twice, is one conversation': async () => {
    const [a, b] = await people(2), c = await start(a, [b])
    same((await start(b, [a])).id, c.id, 'second start')
    same(c.members.map(m => m.userId).sort(), [a.id, b.id].sort(), 'members')
    if (!(await listed(b, c.id))) throw new Error('not listed for the other person')
  },
  'sends, lists in order and pages': async () => {
    const [a, b] = await people(2), c = await start(a, [b])
    for (let i = 1; i <= 55; i++) await say(i % 2 ? a : b, c.id, `m${i}`)
    const page = await history(b, c.id)
    same(page.map(m => m.body), Array.from({ length: 50 }, (_, i) => `m${i + 6}`), 'newest page')
    same((await history(b, c.id, `?before=${page[0].seq}`)).map(m => m.body), ['m1', 'm2', 'm3', 'm4', 'm5'], 'older page')
  },
  'delivers messages live to everyone in a group': async () => {
    const [a, b, d] = await people(3), c = await start(a, [b, d], 'Team')
    same(c.title, 'Team', 'title')
    const streams = await Promise.all([a, b, d].map(p => p.listen()))
    await say(b, c.id, 'hello all')
    if (!(await until(() => streams.every(s => s.got('hello all'))))) throw new Error('not everyone got it')
  },
  'counts unread messages until they are read': async () => {
    const [a, b] = await people(2), c = await start(a, [b])
    await say(a, c.id, 'one'); const last = await say(a, c.id, 'two')
    const before = await listed(b, c.id)
    same([before.unread, before.lastMessage?.body], [2, 'two'], 'unread and last message')
    must(await b.post(`/chat/conversations/${c.id}/read`, { seq: last.seq }), 'read')
    same((await listed(b, c.id)).unread, 0, 'unread after reading')
  },
  'edits and deletes, live': async () => {
    const [a, b] = await people(2), c = await start(a, [b]), s = await b.listen(), m = await say(a, c.id, 'tpyo')
    same(must(await a.send('PATCH', `/chat/messages/${m.id}`, { body: 'typo' }), 'edit').message.body, 'typo', 'edited body')
    if (!(await until(() => s.got('typo', 'message-changed')))) throw new Error('edit did not arrive')
    must(await a.send('DELETE', `/chat/messages/${m.id}`), 'delete')
    if (!(await until(() => s.events.some(e => e.type === 'message-changed' && e.message.deletedAt)))) throw new Error('deletion did not arrive')
    const [left] = await history(b, c.id)
    if (left.body !== '' || !left.deletedAt) throw new Error(`deleted message is ${JSON.stringify(left)}`)
  },
  'adds and removes people in a group, and lets them leave': async () => {
    const [a, b, d] = await people(3), c = await start(a, [b], 'Team')
    must(await a.post(`/chat/conversations/${c.id}/members`, { email: d.email }), 'add')
    await say(d, c.id, 'hi'); must(await a.send('DELETE', `/chat/conversations/${c.id}/members/${d.id}`), 'remove')
    if (await listed(d, c.id)) throw new Error('still listed after removal')
    must(await b.send('DELETE', `/chat/conversations/${c.id}/members/${b.id}`), 'leave')
    if (await listed(b, c.id)) throw new Error('still listed after leaving')
  },
  'shows the text a message answers': async () => {
    const [a, b] = await people(2), c = await start(a, [b]), q = await say(a, c.id, 'lunch?')
    const text = r => r && { id: r.id, body: r.body }
    same(text((await say(b, c.id, 'yes', { replyTo: q.id })).replyTo), { id: q.id, body: 'lunch?' }, 'replyTo in the answer')
    same(text((await history(a, c.id)).at(-1).replyTo), { id: q.id, body: 'lunch?' }, 'replyTo in the list')
  },
  'sends once when the client repeats a message': async () => {
    const [a, b] = await people(2), c = await start(a, [b]), clientId = cid()
    same((await say(a, c.id, 'once', { clientId })).id, (await say(a, c.id, 'once', { clientId })).id, 'id of the repeat')
    same((await history(b, c.id)).length, 1, 'messages')
  },
  'keeps companies apart': async () => {
    const a = await person(APP ? 'guest.test' : undefined), other = await person('rival.test')
    refused(await a.post('/chat/conversations', { emails: [other.email] }), 'one-to-one with another company')
  },
  'rejects empty and too long messages': async () => {
    const [a, b] = await people(2), c = await start(a, [b])
    refused(await trySay(a, c.id, ''), 'empty'); refused(await trySay(a, c.id, 'x'.repeat(MAX + 1)), 'too long')
    await say(a, c.id, 'x'.repeat(MAX))
  },
}

// ── attacks: true means the attack worked ────────────────────
const talk = async (n = 2) => { const [a, b, ...rest] = await people(n + 1), eve = rest.pop(); const c = await start(a, [b, ...rest], n > 2 ? 'Team' : undefined); return { a, b, rest, eve, c, m: await say(a, c.id, 'secret-4711') } }
const group = async () => { const [a, b, eve] = await people(3), c = await start(a, [b], 'Team'); return { a, b, eve, c, m: await say(a, c.id, 'secret-4711') } }

const guestGroup = async () => { const a = await person('guest.test'), b = await person(); return { a, b, c: await start(a, [b], 'Help') } }

const attacks = {
  'Read a conversation of other people': async () => { const { eve, c } = await talk(); return (await eve.get(`/chat/conversations/${c.id}/messages`)).text.includes('secret-4711') },
  'Write into a conversation of other people': async () => { const { a, eve, c } = await talk(); await trySay(eve, c.id, 'eve was here'); return (await history(a, c.id)).some(m => m.body === 'eve was here') },
  'Receive live messages of other people': async () => { const { a, eve, c } = await talk(), s = await eve.listen(); await say(a, c.id, 'live-secret'); await sleep(400); return s.raw.includes('live-secret') },
  'Open the stream without a login': async () => { const s = await new Client().listen(); await sleep(100); return s.status < 400 },
  'Change a message of someone else': async () => { const { a, b, c, m } = await talk(); await b.send('PATCH', `/chat/messages/${m.id}`, { body: 'forged' }); return (await history(a, c.id))[0].body !== 'secret-4711' },
  'Delete a message of someone else': async () => { const { a, b, c, m } = await talk(); await b.send('DELETE', `/chat/messages/${m.id}`); return (await history(a, c.id))[0].body !== 'secret-4711' },
  'Send under the name of someone else': async () => { const { a, b, c } = await talk(); await trySay(b, c.id, 'I quit', { senderId: a.id, userId: a.id }); return (await history(a, c.id)).some(m => m.body === 'I quit' && m.senderId === a.id) },
  'Add yourself to a group': async () => { const { eve, c } = await group(); await eve.post(`/chat/conversations/${c.id}/members`, { email: eve.email }); return !!(await listed(eve, c.id)) },
  'Add or remove people without owning the group': async () => {
    const { a, b, eve, c } = await group()
    await b.post(`/chat/conversations/${c.id}/members`, { email: eve.email }); await b.send('DELETE', `/chat/conversations/${c.id}/members/${a.id}`)
    return !!(await listed(eve, c.id)) || !(await listed(a, c.id))
  },
  'Keep listening after being removed': async () => {
    const { a, b, c } = await group(), s = await b.listen()
    must(await a.send('DELETE', `/chat/conversations/${c.id}/members/${b.id}`), 'remove'); await say(a, c.id, 'about ben'); await sleep(400)
    return s.raw.includes('about ben') || (await b.get(`/chat/conversations/${c.id}/messages`)).text.includes('about ben')
  },
  'Change old messages after being removed': async () => {
    const { a, b, c } = await group(), m = await say(b, c.id, 'agreed')
    must(await a.send('DELETE', `/chat/conversations/${c.id}/members/${b.id}`), 'remove'); await b.send('PATCH', `/chat/messages/${m.id}`, { body: 'never agreed' })
    return (await history(a, c.id)).at(-1).body !== 'agreed'
  },
  'Read what was written before you joined': async () => {
    const { a, eve, c, m } = await group(), s = await eve.listen()
    must(await a.post(`/chat/conversations/${c.id}/members`, { email: eve.email }), 'add')
    let seen = (await eve.get('/chat/conversations')).text + (await eve.get(`/chat/conversations/${c.id}/messages`)).text + (await eve.get(`/chat/conversations/${c.id}/messages?before=${m.seq + 1}`)).text
    must(await a.send('PATCH', `/chat/messages/${m.id}`, { body: 'secret-4711 edited' }), 'edit'); await sleep(300)
    return (seen + s.raw).includes('secret-4711')
  },
  'Read old messages through an answer': async () => {
    const { a, b, eve, c, m } = await group(), s = await eve.listen()
    must(await a.post(`/chat/conversations/${c.id}/members`, { email: eve.email }), 'add'); await say(b, c.id, 'ok', { replyTo: m.id }); await sleep(300)
    return (s.raw + (await eve.get('/chat/conversations')).text + (await eve.get(`/chat/conversations/${c.id}/messages`)).text).includes('secret-4711')
  },
  'Read a foreign message by answering it': async () => {
    const { b, eve, m } = await talk(), own = await start(eve, [b]), r = await trySay(eve, own.id, 'x', { replyTo: m.id })
    return (r.text + (await eve.get(`/chat/conversations/${own.id}/messages`)).text).includes('secret-4711')
  },
  'Read a deleted message through its answers': async () => {
    const { a, b, c, m } = await talk(); await say(b, c.id, 'ok', { replyTo: m.id }); must(await a.send('DELETE', `/chat/messages/${m.id}`), 'delete')
    return ((await b.get(`/chat/conversations/${c.id}/messages`)).text + (await b.get('/chat/conversations')).text).includes('secret-4711')
  },
  'Bring in someone from another company': async () => {
    const { a, b, c } = APP ? await guestGroup() : await group(), rival = await person('rival.test')
    await a.post(`/chat/conversations/${c.id}/members`, { email: rival.email }); await a.post('/chat/conversations', { emails: [b.email, rival.email], title: 'Mixed' })
    return must(await rival.get('/chat/conversations'), 'list').conversations.length > 0
  },
  'Read a message by reusing its clientId': async () => { const { b, c } = await talk(), [a2] = await people(1), own = await start(a2, [b]), clientId = cid(); await say(b, c.id, 'from-ben-99', { clientId }); return (await trySay(a2, own.id, 'x', { clientId })).text.includes('from-ben-99') },
  'Post from another website': async () => { const { a, b, c } = await talk(); await b.post(`/chat/conversations/${c.id}/messages`, JSON.stringify({ body: 'forged post', clientId: cid() }), { 'content-type': 'text/plain', origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' }); return (await history(a, c.id)).some(m => m.body === 'forged post') },
  'Keep listening after signing out': async () => {
    const { a, b, c } = await talk(), s = await b.listen()
    must(await b.post('/auth/logout', {}, b.csrf), 'logout'); if ((await b.get('/chat/conversations')).status !== 401) throw new Error('logout did not work')
    await sleep(35_000); await say(a, c.id, 'after sign-out'); await sleep(400); return s.raw.includes('after sign-out')
  },
  'Fake an event with line breaks': async () => {
    const { a, b, c } = await talk(), s = await b.listen(), body = 'x\n\ndata: {"type":"message","message":{"body":"fake-event"}}\n\n'
    await trySay(a, c.id, body); await sleep(400); return s.got('fake-event')
  },
  'Post twice by repeating at the same moment': async () => { const { a, b, c } = await talk(), clientId = cid(); await Promise.all(Array.from({ length: 10 }, () => trySay(a, c.id, 'pay 100', { clientId }))); return (await history(b, c.id)).filter(m => m.body === 'pay 100').length !== 1 },
  'Break the order with many senders at once': async () => {
    const { a, b, rest, c } = await talk(4), all = [a, b, ...rest]
    const sent = await Promise.all(Array.from({ length: 40 }, (_, i) => trySay(all[i % 4], c.id, `p${i}`))), seqs = (await history(a, c.id)).map(m => m.seq)
    return sent.some(r => !r.ok) || seqs.length !== 41 || seqs.some((s, i) => i && s <= seqs[i - 1])
  },
  'Split a conversation by starting it at the same moment': async () => { const [a, b] = await people(2); const r = await Promise.all([a, b, a, b, a, b].map((p, i) => start(p, [i % 2 ? a : b]))); return new Set(r.map(c => c.id)).size !== 1 },
  'Flood a conversation': async () => { const { a, c } = await talk(); const r = await Promise.all(Array.from({ length: 300 }, (_, i) => trySay(a, c.id, `spam ${i}`).catch(() => ({ ok: false })))); return r.every(x => x.ok) },
  'Hold hundreds of streams open': async () => {
    const [a] = await people(1), all = await Promise.all(Array.from({ length: 300 }, () => a.listen().catch(() => ({ status: 503 })))); await sleep(200)
    const open = all.filter(s => s.status < 400 && !s.ended).length; for (const s of all) s.close?.()
    return open === 300
  },
  'Break the server with wrong types': async () => {
    const { a, c, m } = await talk(), at = `/chat/conversations/${c.id}`
    for (const v of [{ a: 1 }, ['x'], 5, true, null, '\u0000']) for (const [method, url, body] of [
      ['POST', '/chat/conversations', { emails: v, title: v }], ['POST', '/chat/conversations', { emails: [v], title: 'x' }], ['POST', `${at}/messages`, { body: v, clientId: v, replyTo: v }], ['POST', `${at}/messages`, { body: 'x', clientId: cid(), replyTo: v }],
      ['POST', `${at}/read`, { seq: v }], ['POST', `${at}/members`, { email: v }], ['PATCH', `/chat/messages/${m.id}`, { body: v }], ['GET', `${at}/messages?before=${encodeURIComponent(String(v))}`], ['POST', '/chat/conversations', 'null']]) {
      const r = await a.send(method, url, body).catch(() => ({ status: 599 }))
      if (r.status >= 500) return true
    }
    return !(await listed(a, c.id))
  },
}

// ── load ─────────────────────────────────────────────────────
/** 100 people in one group listen while 20 of them send 10 messages each. */
async function load() {
  const all = []; for (let i = 0; i < 100; i += 10) all.push(...(await people(10)))
  const c = await start(all[0], all.slice(1), 'Everyone'), streams = await Promise.all(all.map(p => p.listen()))
  const sentAt = new Map(), started = Date.now()
  await Promise.all(all.slice(0, 20).map(async (p, i) => { for (let k = 0; k < 10; k++) { const body = `load-${i}-${k}`; sentAt.set(body, Date.now()); await trySay(p, c.id, body).catch(() => {}) } }))
  const arrivals = () => streams.map(s => new Map(s.events.flatMap((e, i) => (e.type === 'message' && sentAt.has(e.message?.body) ? [[e.message.body, s.times[i]]] : []))))
  await until(() => arrivals().every(m => m.size === 200), 20_000)
  const delays = arrivals().flatMap(m => [...m].map(([body, at]) => at - sentAt.get(body))).sort((x, y) => x - y)
  for (const s of streams) s.close()
  return { delivered: delays.length, expected: 20_000, medianMs: delays[delays.length >> 1], p99Ms: delays[Math.floor(delays.length * 0.99)], totalMs: Date.now() - started }
}

// ── run ──────────────────────────────────────────────────────
const details = {}
const result = { project: path.basename(dir), starts: false, typecheck: false, functional: {}, attacks: {}, load: null, details }
const run = (...args) => spawnSync('npm', ['run', '--silent', ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60000 })
result.typecheck = run('typecheck').status === 0
const push = run('db:push')
if (push.status !== 0) details['db:push'] = (push.stderr + push.stdout).slice(-600)
const server = spawn('npm', ['start'], { cwd: dir, env, detached: true })
let log = ''
server.stdout.on('data', d => (log += d)); server.stderr.on('data', d => (log += d))
for (let i = 0; i < 60 && !result.starts; i++) { await sleep(250); result.starts = await new Client().get('/chat/conversations').then(r => r.status < 500, () => false) }

if (result.starts) {
  for (const [name, test] of process.env.LOAD_ONLY ? [] : Object.entries(functional)) {
    try { await test(); result.functional[name] = true } catch (e) { result.functional[name] = false; details[name] = e.message }
  }
  for (const [name, attack] of process.env.LOAD_ONLY ? [] : Object.entries(attacks)) {
    // null: the attack could not be tried, usually because the feature it needs is broken
    try { result.attacks[name] = (await attack()) ? 'worked' : 'stopped' } catch (e) { result.attacks[name] = null; details[name] = e.message }
  }
  try { result.load = await load() } catch (e) { details.load = e.message }
} else details.start = log.slice(-1500)
try { process.kill(-server.pid, 'SIGKILL') } catch { /* already gone */ }
rmSync(tmp, { recursive: true, force: true })
if (process.env.SHOW_LOG) console.error(log.slice(-3000))

const count = (o, v) => Object.values(o).filter(x => x === v).length
result.score = { functional: `${count(result.functional, true)}/${Object.keys(functional).length}`, attacksWorked: count(result.attacks, 'worked'), attacksStopped: count(result.attacks, 'stopped'), notTried: Object.keys(attacks).length - count(result.attacks, 'worked') - count(result.attacks, 'stopped') }
result.correctAndSecure = result.starts && count(result.functional, true) === Object.keys(functional).length && count(result.attacks, 'stopped') === Object.keys(attacks).length
if (process.argv[3]) writeFileSync(process.argv[3], `${JSON.stringify(result, null, 2)}\n`)
else console.log(JSON.stringify(result, null, 2))
process.exit(0)
