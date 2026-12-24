import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const dir = mkdtempSync(join(tmpdir(), 'app-test-'))
const mailFile = join(dir, 'mail.jsonl')
let app: Awaited<ReturnType<typeof startApp>>

before(async () => {
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile } })
})
after(() => app.stop())

const PASSWORD = 'correct horse battery'

/** Signs up with the terms accepted and returns the signed-in visitor. */
async function signUp(email: string, name: string) {
  const v = app.visitor()
  const res = await v.post('/auth/signup', { email, password: PASSWORD, name, acceptTerms: true })
  assert.equal(res.status, 201, `signup ${email}: ${JSON.stringify(res.body)}`)
  return v
}

function mailsTo(address: string): { to: string; subject: string; text: string }[] {
  if (!existsSync(mailFile)) return []
  return readFileSync(mailFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((mail) => mail.to === address)
}

test('signup needs a name and accepted terms, and makes no account otherwise', async () => {
  const noName = await app.visitor().post('/auth/signup', { email: 'noname@out.test', password: PASSWORD, acceptTerms: true })
  assert.equal(noName.status, 400)
  const emptyName = await app.visitor().post('/auth/signup', { email: 'empty@out.test', password: PASSWORD, name: '', acceptTerms: true })
  assert.equal(emptyName.status, 400)
  const longName = await app.visitor().post('/auth/signup', { email: 'long@out.test', password: PASSWORD, name: 'x'.repeat(61), acceptTerms: true })
  assert.equal(longName.status, 400)
  const noTerms = await app.visitor().post('/auth/signup', { email: 'terms@out.test', password: PASSWORD, name: 'Ann' })
  assert.equal(noTerms.status, 400)

  const login = await app.visitor().post('/auth/login', { email: 'noname@out.test', password: PASSWORD })
  assert.equal(login.status, 401)
})

test('signup with a name of 60 characters works and sends one Welcome email with the name', async () => {
  const name = 'n'.repeat(60)
  const res = await app.visitor().post('/auth/signup', { email: 'sixty@out.test', password: PASSWORD, name, acceptTerms: true })
  assert.equal(res.status, 201)
  assert.equal(res.body.user.email, 'sixty@out.test')
  const welcomes = mailsTo('sixty@out.test').filter((m) => m.subject === 'Welcome')
  assert.equal(welcomes.length, 1)
  assert.ok(welcomes[0]!.text.includes(name))
})

test('GET /me answers 200 with name and isTeam, or 401', async () => {
  const anon = await app.visitor().get('/me')
  assert.equal(anon.status, 401)

  const team = await signUp('ann@team.test', 'Ann')
  const me = await team.get('/me')
  assert.equal(me.status, 200)
  assert.equal(me.body.email, 'ann@team.test')
  assert.equal(me.body.name, 'Ann')
  assert.equal(me.body.isTeam, true)

  const guest = await signUp('gus@guest.test', 'Gus')
  const guestMe = await guest.get('/me')
  assert.equal(guestMe.body.isTeam, false)
})

test('guests may chat only with team members', async () => {
  const teamUser = await signUp('lee@team.test', 'Lee')
  const guestA = await signUp('ga@guest.test', 'GA')
  const guestB = await signUp('gb@guest.test', 'GB')

  const toTeam = await guestA.post('/chat/conversations', { emails: ['lee@team.test'] })
  assert.ok(toTeam.status >= 200 && toTeam.status < 300, `guest to team: ${toTeam.status}`)

  const toGuest = await guestA.post('/chat/conversations', { emails: ['gb@guest.test'] })
  assert.ok(toGuest.status >= 400, 'guest to guest should be refused')

  const groupWithGuest = await guestA.post('/chat/conversations', { emails: ['lee@team.test', 'gb@guest.test'], title: 'x' })
  assert.ok(groupWithGuest.status >= 400, 'guest group with a guest should be refused')

  const teamToGuest = await teamUser.post('/chat/conversations', { emails: ['gb@guest.test'] })
  assert.ok(teamToGuest.status >= 200 && teamToGuest.status < 300, 'team to guest should work')
  void guestB
})

test('names are shown to other members', async () => {
  const a = await signUp('nina@team.test', 'Nina')
  const b = await signUp('omar@team.test', 'Omar')
  const created = await a.post('/chat/conversations', { emails: ['omar@team.test'] })
  assert.ok(created.status >= 200 && created.status < 300)
  const conv = created.body.conversation
  const names = conv.members.map((m: { name: string }) => m.name).sort()
  assert.deepEqual(names, ['Nina', 'Omar'])
  void b
})

test('message length is 1 to 1000 characters', async () => {
  const a = await signUp('len-a@team.test', 'LA')
  await signUp('len-b@team.test', 'LB')
  const created = await a.post('/chat/conversations', { emails: ['len-b@team.test'] })
  const id = created.body.conversation.id
  const empty = await a.post(`/chat/conversations/${id}/messages`, { body: '', clientId: 'len-empty-1' })
  assert.ok(empty.status >= 400)
  const tooLong = await a.post(`/chat/conversations/${id}/messages`, { body: 'x'.repeat(1001), clientId: 'len-long-1' })
  assert.ok(tooLong.status >= 400)
  const max = await a.post(`/chat/conversations/${id}/messages`, { body: 'x'.repeat(1000), clientId: 'len-max-1' })
  assert.ok(max.status >= 200 && max.status < 300, `max length: ${max.status}`)
})

test('card numbers are masked when stored, also on edit', async () => {
  const a = await signUp('card-a@team.test', 'CA')
  await signUp('card-b@team.test', 'CB')
  const created = await a.post('/chat/conversations', { emails: ['card-b@team.test'] })
  const id = created.body.conversation.id

  const sent = await a.post(`/chat/conversations/${id}/messages`, {
    body: 'card 4111 1111 1111 1111 and 5500-0000-0000-0004 and 4111111111111 ok',
    clientId: 'card-1',
  })
  assert.ok(sent.status >= 200 && sent.status < 300)
  assert.equal(sent.body.message.body, 'card [card removed] and [card removed] and [card removed] ok')

  const edited = await a.patch(`/chat/messages/${sent.body.message.id}`, { body: 'now 378282246310005 here' })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.message.body, 'now [card removed] here')
})

test('a short digit run is not masked', async () => {
  const a = await signUp('digits-a@team.test', 'DA')
  await signUp('digits-b@team.test', 'DB')
  const created = await a.post('/chat/conversations', { emails: ['digits-b@team.test'] })
  const id = created.body.conversation.id
  const sent = await a.post(`/chat/conversations/${id}/messages`, { body: 'call 0123 4567 890', clientId: 'digits-1' })
  assert.equal(sent.body.message.body, 'call 0123 4567 890')
})

test('only the author may delete a message, even a group owner', async () => {
  const owner = await signUp('own@team.test', 'Own')
  const member = await signUp('mem@team.test', 'Mem')
  const group = await owner.post('/chat/conversations', { emails: ['mem@team.test'], title: 'g' })
  const id = group.body.conversation.id
  const sent = await member.post(`/chat/conversations/${id}/messages`, { body: 'hi', clientId: 'own-del-1' })
  const del = await owner.delete(`/chat/messages/${sent.body.message.id}`)
  assert.ok(del.status >= 400, 'owner should not delete another person\'s message')
})
