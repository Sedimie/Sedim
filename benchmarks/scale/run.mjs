// Load test of a stamped chat on real servers, Postgres and Redis.
// Usage: node run.mjs <app> <servers> <people online> <messages per second> [group size] [seconds]
// Everyone has one open stream and is in one group. Each request goes to a random server, as behind a balancer
// without sticky sessions, so most messages have to cross from one server to another.
// The app needs DATABASE_URL and REDIS_URL. Everything runs on one machine, the load included.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const [dir, servers, people, rate, size = 50, seconds = 15] = process.argv.slice(2).map((v, i) => (i ? Number(v) : path.resolve(v)))
const { Client } = createRequire(path.join(dir, 'package.json'))('pg')
const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect()

// written straight into the database, because thousands of password hashes would take minutes
const run = randomUUID().slice(0, 8), groups = Math.ceil(people / size)
const fill = (table, columns, select, n) => db.query(`insert into ${table} (${columns}) select ${select} from generate_series(0, ${n - 1}) i`)
await fill('users', 'id, email', `'${run}-' || i, '${run}-' || i || '@load.test'`, people)
await fill('sessions', 'id, user_id, expires_at', `encode(sha256(('token-${run}-' || i)::bytea), 'hex'), '${run}-' || i, now() + interval '30 days'`, people)
await fill('chat_conversations', 'id, title, created_at, updated_at', `'${run}-' || i, 'Group', now(), now()`, groups)
await fill('chat_members', 'conversation_id, user_id, name, role, joined_seq, last_read_seq', `'${run}-' || (i / ${size}), '${run}-' || i, 'P' || i, 'member', 0, 0`, people)
// a real database has statistics about its tables, a freshly filled one does not
await db.query('analyze')

const ports = Array.from({ length: servers }, (_, i) => 27700 + i)
const children = ports.map(port => spawn('node', ['--import', 'tsx', 'src/server.ts'], { cwd: dir, env: { ...process.env, NODE_ENV: 'production', PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'] }))
const stop = () => children.forEach(c => c.kill())
process.on('exit', stop)
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 })
const call = (port, method, url, i, body, onResponse) => new Promise((resolve, reject) => {
  const req = http.request({ port, host: '127.0.0.1', method, path: url, agent: onResponse ? false : agent, headers: { cookie: `auth_session=token-${run}-${i}`, ...(body && { 'content-type': 'application/json' }) } }, res => {
    if (onResponse) return resolve(onResponse(res))
    res.resume().on('end', () => resolve(res.statusCode))
  })
  req.on('error', reject).end(body && JSON.stringify(body))
})
for (const port of ports) while (!(await call(port, 'GET', '/chat/conversations', 0).catch(() => 0))) await sleep(100)

const delays = []; let expected = 0, dropped = 0, slowest = 0
const listen = i => call(ports[i % servers], 'GET', '/chat/events', i, null, res => new Promise((ready, fail) => {
  if (res.statusCode !== 200) return fail(new Error(`stream ${res.statusCode}`))
  let rest = ''
  res.setEncoding('utf8').on('data', text => {
    const lines = (rest + text).split('\n'); rest = lines.pop()
    for (const line of lines) { if (line.startsWith('event: ready')) ready(); const at = /"body":"at (\d+)/.exec(line); if (at) delays.push(Date.now() - Number(at[1])) }
  }).on('close', () => { dropped++ })
}))
const connecting = Date.now()
for (let i = 0; i < people; i += 200) await Promise.all(Array.from({ length: Math.min(200, people - i) }, (_, k) => listen(i + k)))
const connectSeconds = (Date.now() - connecting) / 1000

// seconds of processor time used so far. 1 per second means a Node process is full
const cpu = pid => { const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) / 100 }
const pids = [process.pid, ...children.map(c => c.pid)], before = pids.map(cpu)
const answers = {}, sends = [], total = rate * seconds, begun = Date.now()
for (let n = 0; n < total; n++) {
  const wait = begun + (n * 1000) / rate - Date.now(); if (wait > 1) await sleep(wait)
  const i = Math.floor(Math.random() * people), g = Math.floor(i / size), at = Date.now()
  sends.push(call(ports[Math.floor(Math.random() * servers)], 'POST', `/chat/conversations/${run}-${g}/messages`, i, { body: `at ${at} hello`, clientId: `m${n}` }).then(status => {
    answers[status] = (answers[status] ?? 0) + 1; slowest = Math.max(slowest, Date.now() - at)
    if (status === 200) expected += Math.min(size, people - g * size)
  }, () => { answers.error = (answers.error ?? 0) + 1 }))
}
await Promise.all(sends)
const [testBusy, ...serversBusy] = pids.map((pid, i) => +((cpu(pid) - before[i]) / ((Date.now() - begun) / 1000)).toFixed(2))
for (let i = 0; i < 40 && delays.length < expected; i++) await sleep(100)
delays.sort((a, b) => a - b)
const at = q => delays[Math.min(delays.length - 1, Math.floor(delays.length * q))]
console.log(JSON.stringify({ servers, people, size, sentPerSecond: Math.round(total / ((Date.now() - begun) / 1000)), wantedPerSecond: rate, answers, delivered: delays.length, expected, dropped, medianMs: at(0.5), p99Ms: at(0.99), slowestSendMs: slowest, connectSeconds, testBusy, serversBusy }))
stop(); process.exit()
