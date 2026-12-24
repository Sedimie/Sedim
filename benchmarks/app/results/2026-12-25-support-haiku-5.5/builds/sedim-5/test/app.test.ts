import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const PASSWORD = 'correct horse battery'
const dir = mkdtempSync(join(tmpdir(), 'app-test-'))
const mailFile = join(dir, 'mail.jsonl')

let app: Awaited<ReturnType<typeof startApp>>

before(async () => {
  app = await startApp({
    env: {
      TEAM_DOMAIN: 'acme.com',
      MAIL_FILE: mailFile,
      DATABASE_URL: `file:${join(dir, 'app.db')}`,
      AUTH_SECRET: 'test-secret-test-secret-test-secret-00',
    },
  })
})
after(() => app.stop())

type Visitor = ReturnType<typeof app.visitor>

async function signup(email: string, name: string): Promise<Visitor> {
  const v = app.visitor()
  const r = await v.post('/auth/signup', { email, password: PASSWORD, name, acceptTerms: true })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  return v
}

function mails(): { to: string; subject: string; text: string }[] {
  if (!existsSync(mailFile)) return []
  return readFileSync(mailFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

const ok = (status: number) => status >= 200 && status < 300

test('signup needs a name of 1 to 60 characters and accepted terms', async () => {
  const v = app.visitor()
  const base = { password: PASSWORD }
  assert.equal((await v.post('/auth/signup', { ...base, email: 'noname@gmail.com', acceptTerms: true })).status, 400)
  assert.equal((await v.post('/auth/signup', { ...base, email: 'empty@gmail.com', name: '   ', acceptTerms: true })).status, 400)
  assert.equal((await v.post('/auth/signup', { ...base, email: 'long@gmail.com', name: 'x'.repeat(61), acceptTerms: true })).status, 400)
  assert.equal((await v.post('/auth/signup', { ...base, email: 'noterms@gmail.com', name: 'Nora' })).status, 400)
  assert.equal((await v.post('/auth/signup', { ...base, email: 'falseterms@gmail.com', name: 'Nora', acceptTerms: false })).status, 400)
  // No account was made by the refused attempts, so the same emails can sign up now.
  await signup('noterms@gmail.com', 'Nora')
})

test('a new account gets one Welcome email with its name', async () => {
  await signup('welcome@gmail.com', 'Wendy')
  const welcome = mails().filter((m) => m.to === 'welcome@gmail.com' && m.subject === 'Welcome')
  assert.equal(welcome.length, 1)
  assert.match(welcome[0]!.text, /Wendy/)
})

test('GET /me answers the user, team flag and name, or 401', async () => {
  const team = await signup('pat@acme.com', 'Pat')
  const me = await team.get('/me')
  assert.equal(me.status, 200)
  assert.equal(me.body.name, 'Pat')
  assert.equal(me.body.email, 'pat@acme.com')
  assert.equal(me.body.isTeam, true)
  assert.ok(me.body.id)

  const guest = await signup('gail@gmail.com', 'Gail')
  assert.equal((await guest.get('/me')).body.isTeam, false)

  assert.equal((await app.visitor().get('/me')).status, 401)
})

test('team and guests may talk to whom the rules allow', async () => {
  const t1 = await signup('team1@acme.com', 'Tia')
  const t2 = await signup('team2@acme.com', 'Tom')
  const g1 = await signup('guest1@gmail.com', 'Gus')
  await signup('guest2@yahoo.com', 'Greta')

  // Guests start chats only with team members. A refused one-to-one looks like no account (404).
  const guestToGuest = await g1.post('/chat/conversations', { emails: ['guest2@yahoo.com'] })
  assert.ok(guestToGuest.status >= 400 && guestToGuest.status < 500, String(guestToGuest.status))
  const guestToTeam = await g1.post('/chat/conversations', { emails: ['team1@acme.com'] })
  assert.ok(ok(guestToTeam.status), JSON.stringify(guestToTeam.body))
  const names = guestToTeam.body.conversation.members.map((m: { name: string }) => m.name).sort()
  assert.deepEqual(names, ['Gus', 'Tia'])

  // A group is owned by its starter: a guest may only add team members.
  const group = await g1.post('/chat/conversations', { emails: ['team2@acme.com'], title: 'Guests' })
  assert.ok(ok(group.status))
  const gid = group.body.conversation.id
  const guestAddsGuest = await g1.post(`/chat/conversations/${gid}/members`, { email: 'guest2@yahoo.com' })
  assert.ok(guestAddsGuest.status >= 400 && guestAddsGuest.status < 500)
  assert.ok(ok((await g1.post(`/chat/conversations/${gid}/members`, { email: 'team1@acme.com' })).status))

  // A team member may add everyone, and start chats with everyone.
  const teamGroup = await t1.post('/chat/conversations', { emails: ['guest1@gmail.com', 'guest2@yahoo.com'], title: 'All' })
  assert.ok(ok(teamGroup.status), JSON.stringify(teamGroup.body))
  assert.ok(ok((await t2.post('/chat/conversations', { emails: ['guest2@yahoo.com'] })).status))
})

test('messages: 1 to 1,000 characters, card numbers replaced on send and edit', async () => {
  const a = await signup('card1@acme.com', 'Cal')
  const b = await signup('card2@acme.com', 'Cy')
  const conv = (await a.post('/chat/conversations', { emails: ['card2@acme.com'] })).body.conversation
  const path = `/chat/conversations/${conv.id}/messages`

  assert.ok((await a.post(path, { body: '', clientId: 'empty1' })).status >= 400)
  assert.ok((await a.post(path, { body: 'x'.repeat(1001), clientId: 'long1' })).status >= 400)
  assert.ok(ok((await a.post(path, { body: 'x'.repeat(1000), clientId: 'max1' })).status))

  const sent = await a.post(path, { body: 'card 4111 1111 1111 1111 and 5500-0000-0000-0004 ok', clientId: 'card-1' })
  assert.ok(ok(sent.status))
  assert.equal(sent.body.message.body, 'card [card removed] and [card removed] ok')

  // Ten digits are not a card number: left alone.
  const phone = await a.post(path, { body: 'call 555 123 4567', clientId: 'phone-1' })
  assert.equal(phone.body.message.body, 'call 555 123 4567')

  const edited = await a.patch(`/chat/messages/${sent.body.message.id}`, { body: 'now 3782-822463-10005' })
  assert.ok(ok(edited.status))
  assert.equal(edited.body.message.body, 'now [card removed]')

  // A retry with the same clientId stores one message.
  const first = await a.post(path, { body: 'once', clientId: 'retry-1' })
  const retry = await a.post(path, { body: 'once', clientId: 'retry-1' })
  assert.equal(first.body.message.id, retry.body.message.id)

  // Only the sender edits or deletes their own message.
  assert.ok((await b.patch(`/chat/messages/${sent.body.message.id}`, { body: 'hi' })).status >= 400)
  const del = await a.delete(`/chat/messages/${first.body.message.id}`)
  assert.ok(ok(del.status))
  assert.equal(del.body.message.body, '')
  assert.ok(del.body.message.deletedAt)
})

test('only the owner of a group removes people; anyone may leave', async () => {
  const owner = await signup('own1@acme.com', 'Ola')
  const other = await signup('own2@acme.com', 'Olaf')
  const third = await signup('own3@acme.com', 'Ivo')
  const g = (await owner.post('/chat/conversations', { emails: ['own2@acme.com', 'own3@acme.com'], title: 'Owned' })).body.conversation
  const otherId = (await other.get('/me')).body.id
  const thirdId = (await third.get('/me')).body.id

  assert.ok((await other.delete(`/chat/conversations/${g.id}/members/${thirdId}`)).status >= 400)
  assert.ok(ok((await owner.delete(`/chat/conversations/${g.id}/members/${otherId}`)).status))
  assert.ok(ok((await third.delete(`/chat/conversations/${g.id}/members/${thirdId}`)).status))
})
