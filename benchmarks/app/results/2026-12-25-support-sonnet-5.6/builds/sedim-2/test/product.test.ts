import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { removeCards } from '../src/cards'
import { startApp } from '../src/sedim/testing'

const mailFile = path.join(mkdtempSync(path.join(tmpdir(), 'mail-')), 'mail.jsonl')
let app: Awaited<ReturnType<typeof startApp>>
let base = ''
before(async () => {
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile, APP_URL: '' } })
  base = (app.visitor() as any).base
})
after(() => app.stop())

const mails = (to: string): { subject: string; text: string }[] =>
  readFileSync(mailFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.to === to)
const join = (email: string, name: string) => app.signUp(email, { name, acceptTerms: true })
type Answer = { status: number; body: any }
const ok = (a: Answer) => {
  assert.ok(a.status < 300, `${a.status} ${JSON.stringify(a.body)}`)
  return a.body
}
const refused = (a: Answer) => {
  assert.ok(a.status >= 400 && a.status < 500, `${a.status} ${JSON.stringify(a.body)}`)
  assert.equal(typeof a.body.error, 'string', JSON.stringify(a.body))
}

function totp(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret.replace(/=/g, '')].map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = createHmac('sha1', key).update(counter).digest()
  return String((h.readUInt32BE(h.at(-1)! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

test('card numbers', () => {
  for (const card of ['4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '1234567890123', '1234567890123456789']) {
    assert.equal(removeCards(`a ${card} b`), 'a [card removed] b')
  }
  for (const kept of ['123456789012', '12345678901234567890', 'call 555-1234']) assert.equal(removeCards(kept), kept)
  assert.ok(!removeCards('4111 1111 1111 1111 2027 123').includes('1111'))
  assert.ok(!removeCards('1111111 4111 1111 1111 1111').includes('1111'))
})

test('signup, welcome, me', async () => {
  const bad = [{}, { name: '', acceptTerms: true }, { name: 'x'.repeat(61), acceptTerms: true }, { name: 'A' }, { name: 'A', acceptTerms: 'true' }, { name: 5, acceptTerms: true }]
  for (const [i, more] of bad.entries()) {
    const v = app.visitor()
    const a = await v.post('/auth/signup', { email: `bad${i}@x.test`, password: 'correct horse battery', ...more })
    assert.equal(a.status, 400, JSON.stringify(a.body))
    refused(await v.post('/auth/login', { email: `bad${i}@x.test`, password: 'correct horse battery' }))
  }
  const ann = await join('ann@team.test', 'Ann')
  const me = ok(await ann.get('/me'))
  assert.deepEqual({ ...me, id: 0 }, { id: 0, email: 'ann@team.test', name: 'Ann', isTeam: true })
  assert.equal(mails('ann@team.test').filter(m => m.subject === 'Welcome' && m.text.includes('Ann')).length, 1)
  assert.equal((await app.visitor().get('/me')).status, 401)
  const again = await app.visitor().post('/auth/signup', { email: 'ann@team.test', password: 'correct horse battery', name: 'A', acceptTerms: true })
  assert.equal(again.status, 409)
  assert.equal(ok(await (await join('sub@sub.team.test', 'S')).get('/me')).isTeam, false)
})

test('two-factor, sessions, reset', async () => {
  const tom = await join('tom@x.test', 'Tom')
  const setup = ok(await tom.post('/auth/totp/setup'))
  assert.equal((await tom.post('/auth/totp/enable', { setupToken: setup.setupToken, code: 'abcdef' })).status, 400)
  const { backupCodes } = ok(await tom.post('/auth/totp/enable', { setupToken: setup.setupToken, code: totp(setup.secret) }))
  const other = app.visitor()
  assert.equal(ok(await other.post('/auth/login', { email: 'tom@x.test', password: 'correct horse battery' })).requiresTotp, true)
  assert.equal((await other.get('/me')).status, 401)
  assert.equal((await other.post('/auth/totp/verify', { code: 'abcdef' })).status, 401)
  assert.equal((await other.post('/auth/totp/backup', { code: 'nope' })).status, 401)
  assert.ok(ok(await other.post('/auth/totp/backup', { code: backupCodes[0] })).user)
  const { sessions } = ok(await tom.get('/auth/sessions'))
  assert.equal(sessions.length, 2)
  ok(await tom.get('/auth/session'))
  // revoke the newest first, so that tom's own session lasts long enough to do it
  for (const s of [...sessions].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))) {
    await tom.post('/auth/sessions/revoke', { sessionId: s.id })
  }
  assert.equal((await other.get('/auth/session')).status, 401)

  const v = app.visitor()
  ok(await v.post('/auth/password-reset/request', { email: 'tom@x.test' }))
  const reset = mails('tom@x.test').find(m => m.text.includes('token='))
  assert.ok(reset, JSON.stringify(mails('tom@x.test')))
  console.log('reset mail:', reset.text)
  const token = decodeURIComponent(/token=([^\s"&]+)/.exec(reset.text)![1]!)
  assert.equal((await v.post('/auth/password-reset/confirm', { token: 'bad', password: 'another long one' })).status, 400)
  ok(await v.post('/auth/password-reset/confirm', { token, password: 'another long one' }))
  ok(await v.post('/auth/login', { email: 'tom@x.test', password: 'another long one' }))
  ok(await v.post('/auth/logout'))
})

test('chat rules', async () => {
  const t = await join('t@team.test', 'Tee')
  const u = await join('u@team.test', 'You')
  const g = await join('g@x.test', 'Gee')
  const h = await join('h@x.test', 'Aitch')
  const uid = ok(await u.get('/me')).id
  refused(await g.post('/chat/conversations', { emails: ['h@x.test'] }))
  refused(await g.post('/chat/conversations', { emails: ['t@team.test', 'h@x.test'], title: 'no' }))
  const direct = ok(await g.post('/chat/conversations', { emails: ['t@team.test'] })).conversation
  assert.equal(ok(await t.post('/chat/conversations', { emails: ['g@x.test'] })).conversation.id, direct.id)
  assert.deepEqual(direct.members.map((m: any) => m.name).sort(), ['Gee', 'Tee'])
  refused(await t.post('/chat/conversations', { emails: ['u@team.test', 'g@x.test'] }))
  refused(await t.post('/chat/conversations', { emails: ['u@team.test', 'g@x.test'], title: '  ' }))
  refused(await t.post('/chat/conversations', { emails: ['u@team.test'], title: 5 }))

  const group = ok(await g.post('/chat/conversations', { emails: ['t@team.test'], title: 'G' })).conversation
  const url = `/chat/conversations/${group.id}`
  refused(await g.post(`${url}/members`, { email: 'h@x.test' }))
  const first = ok(await g.post(`${url}/messages`, { body: 'card 4111 1111 1111 1111', clientId: 'a1' })).message
  assert.equal(first.body, 'card [card removed]')
  assert.equal(ok(await g.post(`${url}/messages`, { body: 'card 4111 1111 1111 1111', clientId: 'a1' })).message.id, first.id)
  refused(await g.post(`${url}/messages`, { body: '', clientId: 'a2' }))
  refused(await g.post(`${url}/messages`, { body: 'x'.repeat(1001), clientId: 'a3' }))
  ok(await g.post(`${url}/messages`, { body: 'x'.repeat(1000), clientId: 'a4' }))
  refused(await g.post(`${url}/messages`, { body: 'x', clientId: 'a_!' }))
  refused(await g.post(`${url}/messages`, { body: 'x', clientId: 'a'.repeat(65) }))
  const reply = ok(await t.post(`${url}/messages`, { body: 'yes', clientId: 'b1', replyTo: first.id })).message
  assert.equal(reply.replyTo.body, 'card [card removed]')
  assert.equal(ok(await g.patch(`/chat/messages/${first.id}`, { body: '4111-1111-1111-1111' })).message.body, '[card removed]')
  refused(await t.patch(`/chat/messages/${first.id}`, { body: 'no' }))
  refused(await g.delete(`/chat/messages/${reply.id}`)) // the owner, but not the writer
  ok(await t.post(`${url}/read`, { seq: reply.seq }))
  ok(await g.post(`${url}/members`, { email: 'u@team.test' }))
  assert.equal(ok(await u.get(`${url}/messages`)).messages.length, 0)
  refused(await t.delete(`${url}/members/${uid}`))
  ok(await g.delete(`${url}/members/${uid}`))
  refused(await u.get(`${url}/messages`))
  refused(await h.get(`${url}/messages`))
  ok(await g.delete(`/chat/messages/${first.id}`))
  const deleted = ok(await t.get(`${url}/messages`)).messages.find((m: any) => m.id === first.id)
  assert.equal(deleted.body, '')
  assert.ok(deleted.deletedAt)
  assert.ok(ok(await t.get('/chat/conversations')).conversations.length >= 2)
})

test('requests as a plain client sends them', async () => {
  const a = await join('p@team.test', 'P')
  await join('q@team.test', 'Q')
  const { conversation } = ok(await a.post('/chat/conversations', { emails: ['q@team.test'], title: 'T' }))
  const url = `/chat/conversations/${conversation.id}`
  const { message } = ok(await a.post(`${url}/messages`, { body: 'hi', clientId: 'z' }))
  const cookie = [...(a as any).cookies].map(([n, v]) => `${n}=${v}`).join('; ')
  const bare = await fetch(`${base}/chat/messages/${message.id}`, { method: 'DELETE', headers: { cookie } })
  assert.ok(bare.ok, `bare DELETE: ${bare.status} ${await bare.text()}`)
  const q = conversation.members.find((m: any) => m.name === 'Q').userId
  const leave = await fetch(`${base}${url}/members/${q}`, { method: 'DELETE', headers: { cookie } })
  assert.ok(leave.ok, `bare member DELETE: ${leave.status} ${await leave.text()}`)

  for (const [method, route] of [['GET', '/chat/conversations'], ['GET', '/chat/events'], ['POST', '/chat/conversations']] as const) {
    const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' && { body: '{}' }) })
    assert.equal(res.status, 401, route)
    assert.equal(typeof ((await res.json()) as any).error, 'string')
  }
  const broken = await fetch(`${base}/chat/conversations`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{' })
  assert.equal(broken.status, 400)
  assert.equal(typeof ((await broken.json()) as any).error, 'string')

  const events = await fetch(`${base}/chat/events`, { headers: { cookie } })
  const reader = events.body!.getReader()
  await a.post(`${url}/messages`, { body: 'live', clientId: 'live' })
  let seen = ''
  while (!seen.includes('"live"')) seen += new TextDecoder().decode((await reader.read()).value)
  await reader.cancel()
})
