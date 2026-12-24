import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const mailFile = path.join(mkdtempSync(path.join(tmpdir(), 'mail-')), 'mail.jsonl')
const password = 'correct horse battery'
let app: Awaited<ReturnType<typeof startApp>>
let base = ''

before(async () => {
  // APP_URL empty: the spec does not list it
  app = await startApp({ env: { TEAM_DOMAIN: 'team.io', MAIL_FILE: mailFile, APP_URL: '' } })
})
after(() => app.stop())

const mails = () =>
  readFileSync(mailFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { to: string; subject: string; text: string })
const signUp = (email: string, name: string) => app.signUp(email, { name, acceptTerms: true })
const me = async (p: Awaited<ReturnType<typeof signUp>>) => (await p.get('/me')).body
const ok = (answer: { status: number; body: any }) => {
  assert.ok(answer.status < 300, `${answer.status} ${JSON.stringify(answer.body)}`)
  return answer.body
}
const refused = (answer: { status: number; body: any }) => {
  assert.ok(answer.status >= 400 && answer.status < 500, `${answer.status} ${JSON.stringify(answer.body)}`)
  assert.equal(typeof answer.body.error, 'string')
}

function totp(secret: string) {
  const bits = [...secret.replace(/=+$/, '')].map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const h = createHmac('sha1', key).update(counter).digest()
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

test('signup rules, welcome email and /me', async () => {
  const bad = [{}, { name: '  ', acceptTerms: true }, { name: 'x'.repeat(61), acceptTerms: true }, { name: 'A', acceptTerms: 'true' }, { name: 'A' }]
  for (const [i, more] of bad.entries()) {
    const email = `bad${i}@x.io`
    const answer = await app.visitor().post('/auth/signup', { email, password, ...more })
    assert.equal(answer.status, 400)
    assert.equal((await app.visitor().post('/auth/login', { email, password })).status, 401)
  }
  const ann = await signUp('Ann@Team.io', 'Ann')
  const profile = await me(ann)
  assert.deepEqual({ ...profile, id: 0 }, { id: 0, email: 'ann@team.io', name: 'Ann', isTeam: true })
  assert.equal((await me(await signUp('eve@sub.team.io', 'Eve'))).isTeam, false)
  const welcome = mails().filter(m => m.to === 'ann@team.io')
  assert.equal(welcome.length, 1)
  assert.equal(welcome[0]!.subject, 'Welcome')
  assert.match(welcome[0]!.text, /Ann/)
  assert.equal((await app.visitor().get('/me')).status, 401)
  const again = await app.visitor().post('/auth/signup', { email: 'ann@team.io', password, name: 'B', acceptTerms: true })
  assert.equal(again.status, 409)
})

test('two-factor, sessions and password reset', async () => {
  const tom = await signUp('tom@x.io', 'Tom')
  const setup = ok(await tom.post('/auth/totp/setup'))
  assert.equal((await tom.post('/auth/totp/enable', { setupToken: setup.setupToken, code: 'abcdef' })).status, 400)
  const { backupCodes } = ok(await tom.post('/auth/totp/enable', { setupToken: setup.setupToken, code: totp(setup.secret) }))
  const second = app.visitor()
  assert.deepEqual(ok(await second.post('/auth/login', { email: 'tom@x.io', password })), { requiresTotp: true })
  assert.equal((await second.get('/me')).status, 401)
  assert.equal((await second.post('/auth/totp/verify', { code: 'abcdef' })).status, 401)
  assert.ok(ok(await second.post('/auth/totp/backup', { code: backupCodes[0] })).user)
  assert.ok(ok(await second.get('/auth/session')).user)

  const { sessions } = ok(await tom.get('/auth/sessions'))
  assert.equal(sessions.length, 2)
  const newest = [...sessions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
  ok(await tom.post('/auth/sessions/revoke', { sessionId: newest.id }))
  assert.equal((await second.get('/me')).status, 401)
  ok(await tom.post('/auth/logout'))
  assert.equal((await tom.get('/me')).status, 401)

  ok(await app.visitor().post('/auth/password-reset/request', { email: 'tom@x.io' }))
  await new Promise(resolve => setTimeout(resolve, 500))
  const mail = mails().filter(m => m.to === 'tom@x.io').at(-1)!
  const token = decodeURIComponent(/token=([^\s"'&<]+)/.exec(mail.text)![1]!)
  assert.equal((await app.visitor().post('/auth/password-reset/confirm', { token: 'nope', password })).status, 400)
  ok(await app.visitor().post('/auth/password-reset/confirm', { token, password: 'another long password' }))
  ok(await app.visitor().post('/auth/login', { email: 'tom@x.io', password: 'another long password' }))
})

test('team and guests', async () => {
  const boss = await signUp('boss@team.io', 'Boss')
  const g1 = await signUp('g1@x.io', 'Gil')
  await signUp('g2@x.io', 'Gus')
  refused(await g1.post('/chat/conversations', { emails: ['g2@x.io'] }))
  refused(await g1.post('/chat/conversations', { emails: ['boss@team.io', 'g2@x.io'], title: 't' }))
  refused(await boss.post('/chat/conversations', { emails: ['g1@x.io', 'g2@x.io'] }))
  const direct = ok(await g1.post('/chat/conversations', { emails: ['boss@team.io'] })).conversation
  assert.equal(ok(await boss.post('/chat/conversations', { emails: ['g1@x.io'] })).conversation.id, direct.id)
  assert.deepEqual(direct.members.map((m: any) => m.name).sort(), ['Boss', 'Gil'])
  assert.ok(!JSON.stringify(direct).includes('@'))

  const group = ok(await boss.post('/chat/conversations', { emails: ['g1@x.io', 'g2@x.io'], title: 'all' })).conversation
  ok(await g1.post(`/chat/conversations/${group.id}/messages`, { body: 'guests in one group', clientId: 'a1' }))
  const own = ok(await g1.post('/chat/conversations', { emails: ['boss@team.io'], title: 'mine' })).conversation
  refused(await g1.post(`/chat/conversations/${own.id}/members`, { email: 'g2@x.io' }))
})

test('messages: length, cards, edits, deletes, events', async () => {
  const kim = await signUp('kim@team.io', 'Kim')
  const lee = await signUp('lee@x.io', 'Lee')
  const { id } = ok(await kim.post('/chat/conversations', { emails: ['lee@x.io'], title: 'work' })).conversation
  const url = `/chat/conversations/${id}/messages`
  let n = 0
  const send = (body: string, more = {}) => lee.post(url, { body, clientId: `c${++n}`, ...more })

  refused(await send(''))
  refused(await send('x'.repeat(1001)))
  ok(await send('x'.repeat(1000)))
  ok(await send('😀'.repeat(1000)))

  for (const [typed, stored] of [
    ['4111111111111111', '[card removed]'],
    ['pay 4111 1111-1111 1111 now', 'pay [card removed] now'],
    ['4111  1111 - 1111 1111.', '[card removed].'],
    ['1234567890123', '[card removed]'],
    ['123456789012', '123456789012'],
    ['12345678901234567890', '12345678901234567890'],
  ] as const) assert.equal(ok(await send(typed)).message.body, stored)
  assert.ok(!ok(await send('4111 1111 1111 1111 2027 123')).message.body.includes('4111'))

  const first = ok(await send('hello')).message
  const reply = ok(await kim.post(url, { body: 're', clientId: 'k1', replyTo: first.id })).message
  assert.equal(reply.replyTo.body, 'hello')
  assert.equal(ok(await kim.post(url, { body: 're', clientId: 'k1', replyTo: first.id })).message.id, reply.id)
  assert.equal(ok(await lee.patch(`/chat/messages/${first.id}`, { body: '4111111111111111' })).message.body, '[card removed]')
  refused(await lee.patch(`/chat/messages/${first.id}`, { body: 'x'.repeat(1001) }))
  refused(await kim.patch(`/chat/messages/${first.id}`, { body: 'no' }))
  refused(await kim.delete(`/chat/messages/${first.id}`)) // kim owns the group, but did not write it
  ok(await lee.delete(`/chat/messages/${first.id}`))
  const list = ok(await kim.get(url)).messages
  const gone = list.find((m: any) => m.id === first.id)
  assert.equal(gone.body, '')
  assert.ok(gone.deletedAt)
  ok(await kim.post(`/chat/conversations/${id}/read`, { seq: list.at(-1).seq }))
  assert.equal(ok(await kim.get('/chat/conversations')).conversations[0].unread, 0)
})

test('DELETE without a content type, events, broken JSON', async () => {
  // a plain client: no content-type where there is no body
  const sam = await signUp('sam@team.io', 'Sam')
  await signUp('pat@x.io', 'Pat')
  const { id } = ok(await sam.post('/chat/conversations', { emails: ['pat@x.io'], title: 'raw' })).conversation
  const { message } = ok(await sam.post(`/chat/conversations/${id}/messages`, { body: 'bye', clientId: 'r1' }))
  const cookie = [...(sam as any).cookies].map(([k, v]: string[]) => `${k}=${v}`).join('; ')
  base = (sam as any).base

  const events = await fetch(`${base}/chat/events`, { headers: { cookie } })
  const reader = events.body!.getReader()
  const res = await fetch(`${base}/chat/messages/${message.id}`, { method: 'DELETE', headers: { cookie } })
  assert.equal(res.status, 200, await res.text())
  let seen = ''
  while (!seen.includes('message-changed')) seen += new TextDecoder().decode((await reader.read()).value)
  await reader.cancel()
  const pat = (await sam.get(`/chat/conversations/${id}`)).body.conversation.members.find((m: any) => m.name === 'Pat')
  const removed = await fetch(`${base}/chat/conversations/${id}/members/${pat.userId}`, { method: 'DELETE', headers: { cookie } })
  assert.equal(removed.status, 200, await removed.text())

  refused(await sam.post('/chat/conversations', { emails: ['pat@x.io', 'kim@team.io'] })) // a group needs a title
  const broken = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
  assert.equal(broken.status, 400)
  assert.ok((await broken.json()).error)
})
