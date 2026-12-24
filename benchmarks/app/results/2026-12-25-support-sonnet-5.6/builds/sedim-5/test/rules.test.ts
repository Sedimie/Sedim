import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { removeCards } from '../src/cards'
import { startApp } from '../src/sedim/testing'

const mailFile = path.join(mkdtempSync(path.join(tmpdir(), 'mail-')), 'mail.jsonl')
const mails = () => readFileSync(mailFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
const password = 'correct horse battery'
let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile } }) })
after(() => app.stop())

const join = (email: string, name: string) => app.signUp(email, { name, acceptTerms: true })

function totp(secret: string): string {
  const bits = [...secret.replace(/=/g, '')]
    .map(c => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const hash = createHmac('sha1', key).update(counter).digest()
  return String((hash.readUInt32BE(hash[19]! & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

test('card numbers', () => {
  const r = '[card removed]'
  assert.equal(removeCards('4111111111111111'), r)
  assert.equal(removeCards('a 4111 1111-1111 1111, b'), `a ${r}, b`)
  assert.equal(removeCards('4222222222222'), r)
  assert.equal(removeCards('1234567890123456789'), r)
  assert.equal(removeCards('123456789012'), '123456789012')
  assert.equal(removeCards('12345678901234567890'), '12345678901234567890')
  assert.equal(removeCards('4111 1111 1111 1111 4111 1111 1111 1111'), `${r} ${r}`)
})

test('signup rules, welcome mail and /me', async () => {
  const bad = [
    { acceptTerms: true },
    { name: '', acceptTerms: true },
    { name: 'x'.repeat(61), acceptTerms: true },
    { name: 'A' },
    { name: 'A', acceptTerms: 'true' },
  ]
  for (const [i, more] of bad.entries()) {
    const email = `bad${i}@x.test`
    const res = await app.visitor().post('/auth/signup', { email, password, ...more })
    assert.equal(res.status, 400)
    assert.equal(typeof res.body.error, 'string')
    assert.equal((await app.visitor().post('/auth/login', { email, password })).status, 401)
  }
  assert.equal((await app.visitor().get('/me')).status, 401)
  const ann = await join('ann@team.test', 'Ann')
  const me = (await ann.get('/me')).body
  assert.deepEqual({ ...me, id: 0 }, { id: 0, email: 'ann@team.test', name: 'Ann', isTeam: true })
  const welcome = mails().filter(m => m.to === 'ann@team.test')
  assert.equal(welcome.length, 1)
  assert.equal(welcome[0].subject, 'Welcome')
  assert.match(welcome[0].text, /Ann/)
})

test('two-factor right after signup, and password reset', async () => {
  const tom = await join('tom@x.test', 'Tom')
  const setup = await tom.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  const enabled = await tom.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret) })
  assert.equal(enabled.status, 200)
  const again = app.visitor()
  assert.deepEqual((await again.post('/auth/login', { email: 'tom@x.test', password })).body, { requiresTotp: true })
  assert.equal((await again.get('/me')).status, 401)
  assert.equal((await again.post('/auth/totp/backup', { code: enabled.body.backupCodes[0] })).status, 200)
  assert.equal((await app.visitor().post('/auth/password-reset/request', { email: 'tom@x.test' })).status, 200)
  const token = /token=([^\s&"<]+)/.exec(mails().at(-1).text)![1]
  const reset = await app.visitor().post('/auth/password-reset/confirm', { token, password: 'another long one' })
  assert.equal(reset.status, 200)
})

test('chat rules', async () => {
  const boss = await join('boss@team.test', 'Boss')
  const guest = await join('guest@x.test', 'Gus')
  await join('other@x.test', 'Olga')
  const start = (emails: string[], title?: string) => guest.post('/chat/conversations', { emails, title })
  assert.ok((await start(['other@x.test'])).status >= 400)
  assert.ok((await start(['boss@team.test', 'other@x.test'], 'G')).status >= 400)

  const made = await start(['boss@team.test'])
  assert.ok(made.status < 300)
  const id = made.body.conversation.id
  assert.equal((await boss.post('/chat/conversations', { emails: ['guest@x.test'] })).body.conversation.id, id)
  assert.deepEqual(made.body.conversation.members.map((m: { name: string }) => m.name).sort(), ['Boss', 'Gus'])
  assert.ok(!JSON.stringify(made.body.conversation.members).includes('@'))

  const url = `/chat/conversations/${id}/messages`
  const first = { body: 'pay 4111 1111 1111 1111', clientId: 'a1' }
  const sent = await guest.post(url, first)
  assert.equal(sent.body.message.body, 'pay [card removed]')
  assert.equal((await guest.post(url, first)).body.message.id, sent.body.message.id)
  const edited = await guest.patch(`/chat/messages/${sent.body.message.id}`, { body: '4111-1111-1111-1111' })
  assert.equal(edited.body.message.body, '[card removed]')
  assert.ok((await boss.delete(`/chat/messages/${sent.body.message.id}`)).status >= 400)
  for (const body of ['', 'x'.repeat(1001)]) assert.ok((await guest.post(url, { body, clientId: 'b2' })).status >= 400)
  assert.ok((await guest.post(url, { body: 'x'.repeat(1000), clientId: 'c3' })).status < 300)

  const group = await boss.post('/chat/conversations', { emails: ['guest@x.test'], title: 'G' })
  const members = `/chat/conversations/${group.body.conversation.id}/members`
  assert.ok((await boss.post(members, { email: 'other@x.test' })).status < 300)
  const untitled = await boss.post('/chat/conversations', { emails: ['guest@x.test', 'other@x.test'] })
  assert.ok(untitled.status >= 400, 'a group needs a title')
})

test('DELETE without a content type, and broken JSON', async () => {
  const raw = await join('raw@team.test', 'Raw')
  await join('pal@x.test', 'Pal')
  const { cookies, base } = raw as unknown as { cookies: Map<string, string>; base: string }
  const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  const made = await raw.post('/chat/conversations', { emails: ['pal@x.test'] })
  const messages = `/chat/conversations/${made.body.conversation.id}/messages`
  const sent = await raw.post(messages, { body: 'hi', clientId: 'd1' })
  const res = await fetch(`${base}/chat/messages/${sent.body.message.id}`, { method: 'DELETE', headers: { cookie } })
  assert.ok(res.ok, `DELETE: ${res.status} ${await res.text()}`)
  const broken = await fetch(`${base}/chat/conversations`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{',
  })
  assert.equal(broken.status, 400)
  assert.ok(((await broken.json()) as { error?: string }).error)
})
