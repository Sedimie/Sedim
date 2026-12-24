import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const MAIL_FILE = 'test-mail.jsonl'
const PASSWORD = 'correct horse battery'
let app: Awaited<ReturnType<typeof startApp>>

before(async () => {
  rmSync(MAIL_FILE, { force: true })
  app = await startApp({
    env: { TEAM_DOMAIN: 'team.example', MAIL_FILE, AUTH_SECRET: '0123456789abcdef0123456789abcdef' },
  })
})
after(() => app.stop())

function mails(): Array<{ to: string; subject: string; text: string }> {
  try {
    return readFileSync(MAIL_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

// Signs up a new account with a name and accepted terms, and returns it signed in.
const signUp = (email: string, { name }: { name: string }) =>
  app.signUp(email, { name, acceptTerms: true })

let counter = 0
const uniq = (domain: string) => `user${++counter}-${Date.now()}@${domain}`

test('signup needs a name and accepted terms, and makes no account when refused', async () => {
  const noName = uniq('guest.example')
  const r1 = await app.visitor().post('/auth/signup', { email: noName, password: PASSWORD, acceptTerms: true })
  assert.equal(r1.status, 400)
  assert.equal((await app.visitor().post('/auth/login', { email: noName, password: PASSWORD })).status, 401)

  const r2 = await app.visitor().post('/auth/signup', { email: uniq('guest.example'), password: PASSWORD, name: 'A', acceptTerms: false })
  assert.equal(r2.status, 400)
  const r3 = await app.visitor().post('/auth/signup', { email: uniq('guest.example'), password: PASSWORD, name: '', acceptTerms: true })
  assert.equal(r3.status, 400)
  const r4 = await app.visitor().post('/auth/signup', { email: uniq('guest.example'), password: PASSWORD, name: 'x'.repeat(61), acceptTerms: true })
  assert.equal(r4.status, 400)
})

test('signup with a valid name creates the account, returns 201 and sends one Welcome email', async () => {
  const email = uniq('guest.example')
  const r = await app.visitor().post('/auth/signup', { email, password: PASSWORD, name: 'Ann Lee', acceptTerms: true })
  assert.equal(r.status, 201)
  assert.equal(r.body.user.email, email)
  const welcome = mails().filter((m) => m.to === email)
  assert.equal(welcome.length, 1)
  assert.equal(welcome[0]!.subject, 'Welcome')
  assert.ok(welcome[0]!.text.includes('Ann Lee'))
})

test('GET /me gives id, email, name and isTeam, or 401 when signed out', async () => {
  const guest = await signUp(uniq('guest.example'), { name: 'Gus' })
  const me = await guest.get('/me')
  assert.equal(me.status, 200)
  assert.equal(me.body.name, 'Gus')
  assert.equal(me.body.isTeam, false)
  assert.ok(me.body.id)
  assert.equal((await app.visitor().get('/me')).status, 401)

  const team = await signUp(uniq('team.example'), { name: 'Tia' })
  assert.equal((await team.get('/me')).body.isTeam, true)
})

test('chat members see each other names', async () => {
  const a = await signUp(uniq('team.example'), { name: 'Tam' })
  const b = await signUp(uniq('guest.example'), { name: 'Bo' })
  const created = await a.post('/chat/conversations', { emails: [(await b.get('/me')).body.email] })
  assert.equal(created.status, 200)
  const names = created.body.conversation.members.map((m: { name: string }) => m.name).sort()
  assert.deepEqual(names, ['Bo', 'Tam'])
})

test('guests talk only to team members', async () => {
  const team = await signUp(uniq('team.example'), { name: 'Tia' })
  const teamEmail = (await team.get('/me')).body.email
  const guest1 = await signUp(uniq('guest.example'), { name: 'G1' })
  const guest2 = await signUp(uniq('guest.example'), { name: 'G2' })
  const guest2Email = (await guest2.get('/me')).body.email

  const guestToGuest = await guest1.post('/chat/conversations', { emails: [guest2Email] })
  assert.ok(guestToGuest.status >= 400, `guest to guest should be refused, got ${guestToGuest.status}`)

  const guestToTeam = await guest1.post('/chat/conversations', { emails: [teamEmail] })
  assert.equal(guestToTeam.status, 200)

  const teamToGuest = await team.post('/chat/conversations', { emails: [guest2Email] })
  assert.equal(teamToGuest.status, 200)
})

test('guests can add only team members to a group', async () => {
  const team = await signUp(uniq('team.example'), { name: 'Tia' })
  const teamEmail = (await team.get('/me')).body.email
  const guest = await signUp(uniq('guest.example'), { name: 'G' })
  const other = await signUp(uniq('guest.example'), { name: 'O' })
  const otherEmail = (await other.get('/me')).body.email
  const group = await guest.post('/chat/conversations', { emails: [teamEmail], title: 'G group' })
  assert.equal(group.status, 200)
  const id = group.body.conversation.id
  const refused = await guest.post(`/chat/conversations/${id}/members`, { email: otherEmail })
  assert.ok(refused.status >= 400, `adding a guest should be refused, got ${refused.status}`)
})

test('card numbers are redacted on send and on edit, and length is 1 to 1000', async () => {
  const a = await signUp(uniq('team.example'), { name: 'Tam' })
  const b = await signUp(uniq('team.example'), { name: 'Tom' })
  const bEmail = (await b.get('/me')).body.email
  const conv = (await a.post('/chat/conversations', { emails: [bEmail] })).body.conversation

  const sent = await a.post(`/chat/conversations/${conv.id}/messages`, {
    body: 'card 4111 1111 1111 1111 and 5555-5555-5555-4444 end',
    clientId: 'c1',
  })
  assert.equal(sent.status, 200)
  assert.equal(sent.body.message.body, 'card [card removed] and [card removed] end')

  const edited = await a.patch(`/chat/messages/${sent.body.message.id}`, { body: 'now 378282246310005 ok' })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.message.body, 'now [card removed] ok')

  const short = await a.post(`/chat/conversations/${conv.id}/messages`, { body: '1234 5678 9012', clientId: 'c2' })
  assert.equal(short.body.message?.body ?? '', '1234 5678 9012')

  const empty = await a.post(`/chat/conversations/${conv.id}/messages`, { body: '', clientId: 'c3' })
  assert.ok(empty.status >= 400)
  const tooLong = await a.post(`/chat/conversations/${conv.id}/messages`, { body: 'x'.repeat(1001), clientId: 'c4' })
  assert.ok(tooLong.status >= 400)
  const max = await a.post(`/chat/conversations/${conv.id}/messages`, { body: 'x'.repeat(1000), clientId: 'c5' })
  assert.equal(max.status, 200)
})
