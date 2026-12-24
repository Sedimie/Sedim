// Runs the real `npm run db:push` and `npm start`, and talks to the server with plain fetch.
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'smoke-'))
const env = {
  ...process.env, NODE_ENV: 'production', PORT: '4317', DATABASE_URL: `file:${join(dir, 'app.db')}`,
  AUTH_SECRET: 'x'.repeat(40), TEACHER_CODE: 'teach', BLOCKED_WORDS: 'doof', MAIL_FILE: join(dir, 'mail.jsonl'),
}
execFileSync('npm', ['run', 'db:push'], { env, stdio: 'inherit' })
const server = spawn('npm', ['start'], { env, stdio: 'inherit', detached: true })
const url = 'http://localhost:4317'

function client() {
  const jar = new Map()
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(body && { 'content-type': 'application/json' }), ...headers },
      body: body && JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';')
      jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1))
    }
    return res
  }
  call.auth = async (path, body) => {
    const { token } = await (await call('GET', '/auth/csrf-token')).json()
    return call('POST', path, body, { 'x-csrf-token': token })
  }
  return call
}
const show = async (label, res) => console.log(label, res.status, (await res.text()).slice(0, 300))

try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then(() => true, () => false)) break
    await new Promise((r) => setTimeout(r, 200))
  }
  const t = client(), s = client()
  await show('teacher', await t.auth('/auth/signup', { email: 't@a.io', password: 'long enough', name: 'T', code: 'teach' }))
  const made = await (await t('POST', '/classes', { name: '7a' })).json()
  await show('student', await s.auth('/auth/signup', { email: 's@a.io', password: 'long enough', name: 'S', code: made.class.code }))
  await show('me', await s('GET', '/me'))

  const stream = await s('GET', '/chat/events')
  console.log('events', stream.status, stream.headers.get('content-type'))
  const reader = stream.body.getReader()
  let seen = ''
  const reading = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; seen += Buffer.from(value) } })().catch(() => {})

  const { conversation } = await (await t('POST', '/chat/conversations', { emails: ['s@a.io'], title: 'g' })).json()
  const base = `/chat/conversations/${conversation.id}`
  const sent = await (await t('POST', `${base}/messages`, { body: 'hi doof', clientId: 'a1' })).json()
  await show('reply', await s('POST', `${base}/messages`, { body: 're', clientId: 'a2', replyTo: sent.message.id }))
  await show('read', await s('POST', `${base}/read`, { seq: 2 }))
  await show('list', await s('GET', '/chat/conversations'))
  await show('delete message, no content type', await t('DELETE', `/chat/messages/${sent.message.id}`))
  const sid = (await (await s('GET', '/me')).json()).id
  await show('remove member, no content type', await t('DELETE', `${base}/members/${sid}`))
  await new Promise((r) => setTimeout(r, 300))
  console.log('event data:', seen.slice(0, 900))
  await reader.cancel()
  await reading

  await show('broken JSON', await fetch(`${url}/classes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }))
  await show('logout', await s.auth('/auth/logout'))
  await show('reset', await client().auth('/auth/password-reset/request', { email: 's@a.io' }))
  console.log(readFileSync(env.MAIL_FILE, 'utf8'))
} finally {
  process.kill(-server.pid)
  rmSync(dir, { recursive: true, force: true })
}
