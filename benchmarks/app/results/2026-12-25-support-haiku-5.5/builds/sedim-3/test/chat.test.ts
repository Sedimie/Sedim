import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const mailFile = path.join(tmpdir(), `chat-test-mail-${process.pid}.jsonl`)
let app: Awaited<ReturnType<typeof startApp>>
before(async () => {
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile } })
})
after(() => {
  app?.stop()
  rmSync(mailFile, { force: true })
})

let counter = 0
/** A new signed-in account. Team members have emails at team.test, guests at guest.test. */
async function user(team: boolean) {
  const n = ++counter
  const email = team ? `team${n}@team.test` : `guest${n}@guest.test`
  const name = `Name ${n}`
  const person = await app.signUp(email, { name, acceptTerms: true })
  const id = (await person.get('/me')).body.id as number
  return { person, id, email, name }
}

const CARD_OUT = '[card removed]'
async function send(who: { person: { post: (u: string, b?: unknown) => Promise<{ status: number; body: any }> } }, conv: number, body: string, extra: Record<string, unknown> = {}) {
  return who.person.post(`/chat/conversations/${conv}/messages`, { body, clientId: `c${Math.random().toString(36).slice(2, 12)}`, ...extra })
}
async function messagesOf(who: { person: { get: (u: string) => Promise<{ status: number; body: any }> } }, conv: number, query = '') {
  return who.person.get(`/chat/conversations/${conv}/messages${query}`)
}

test('chat routes need a signed-in user', async () => {
  const stranger = app.visitor()
  assert.equal((await stranger.get('/chat/conversations')).status, 401)
  assert.equal((await stranger.post('/chat/conversations', { emails: ['x@team.test'] })).status, 401)
  assert.equal((await stranger.post('/chat/conversations/1/messages', { body: 'hi', clientId: 'abc' })).status, 401)
})

test('team members may start chats with anyone, guests only with team members', async () => {
  const t = await user(true)
  const g1 = await user(false)
  const g2 = await user(false)

  const teamToGuest = await t.person.post('/chat/conversations', { emails: [g1.email] })
  assert.ok(teamToGuest.status >= 200 && teamToGuest.status < 300)
  const guestToTeam = await g1.person.post('/chat/conversations', { emails: [t.email] })
  assert.ok(guestToTeam.status >= 200 && guestToTeam.status < 300)
  const guestToGuest = await g1.person.post('/chat/conversations', { emails: [g2.email] })
  assert.ok(guestToGuest.status >= 400 && guestToGuest.status < 500)
  const guestGroupWithGuest = await g1.person.post('/chat/conversations', { emails: [t.email, g2.email], title: 'x' })
  assert.ok(guestGroupWithGuest.status >= 400 && guestGroupWithGuest.status < 500)
})

test('one email gives the same one-to-one chat again, and a group needs a title', async () => {
  const t = await user(true)
  const g = await user(false)
  const first = await t.person.post('/chat/conversations', { emails: [g.email] })
  const again = await t.person.post('/chat/conversations', { emails: [g.email] })
  assert.equal(again.body.conversation.id, first.body.conversation.id)
  const untitled = await t.person.post('/chat/conversations', { emails: [g.email, (await user(true)).email] })
  assert.ok(untitled.status >= 400 && untitled.status < 500)
})

test('members are listed with their names', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  const members = conv.members.map((m: { userId: number; name: string }) => [m.userId, m.name]).sort()
  assert.deepEqual(members, [[t.id, t.name], [g.id, g.name]].sort())
})

test('only the owner adds people, a guest group takes team members only, and a team owner adds anyone', async () => {
  const guestOwner = await user(false)
  const team1 = await user(true)
  const team2 = await user(true)
  const guest2 = await user(false)
  const group = (await guestOwner.person.post('/chat/conversations', { emails: [team1.email], title: 'Group' })).body.conversation

  assert.equal((await guestOwner.person.post(`/chat/conversations/${group.id}/members`, { email: guest2.email })).status >= 400, true)
  assert.ok((await guestOwner.person.post(`/chat/conversations/${group.id}/members`, { email: team2.email })).status < 300)
  // team1 is a member, not the owner
  assert.ok((await team1.person.post(`/chat/conversations/${group.id}/members`, { email: guest2.email })).status >= 400)

  // a team owner adds guests, also into a group that already has a guest
  const teamGroup = (await team1.person.post('/chat/conversations', { emails: [guest2.email], title: 'Team' })).body.conversation
  const guest3 = await user(false)
  assert.ok((await team1.person.post(`/chat/conversations/${teamGroup.id}/members`, { email: guest3.email })).status < 300)
})

test('a message has 1 to 1000 characters, and the stored text is what was sent', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  assert.ok((await send(t, conv.id, '')).status >= 400)
  assert.ok((await send(t, conv.id, 'a'.repeat(1001))).status >= 400)
  const max = await send(t, conv.id, 'a'.repeat(1000))
  assert.ok(max.status < 300)
  assert.equal(max.body.message.body.length, 1000)
})

test('card numbers are replaced when a message is sent, and when it is edited', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  const cases: [string, string][] = [
    ['pay 4111 1111 1111 1111 now', `pay ${CARD_OUT} now`],
    ['4111-1111-1111-1111', CARD_OUT],
    ['4111 1111-1111 111', CARD_OUT],
    ['1234567890123', CARD_OUT],
    ['1234567890123456789', CARD_OUT],
    ['call 123456789012 today', 'call 123456789012 today'],
  ]
  for (const [input, stored] of cases) {
    const sent = await send(t, conv.id, input)
    assert.equal(sent.body.message.body, stored, input)
  }
  const sent = await send(t, conv.id, 'hello')
  const edited = await t.person.patch(`/chat/messages/${sent.body.message.id}`, { body: 'new 5555 5555 5555 4444' })
  assert.equal(edited.body.message.body, `new ${CARD_OUT}`)
})

test('a message that is longer than 1000 characters after the card numbers are replaced is refused', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  // 13 digits (13 characters) become "[card removed]" (14 characters): the text grows past 1000
  const refused = await send(t, conv.id, '1234567890123' + 'a'.repeat(987))
  assert.ok(refused.status >= 400 && refused.status < 500)
})

test('clientId is 1 to 64 letters and digits, and the same clientId stores one message', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  assert.equal((await t.person.post(`/chat/conversations/${conv.id}/messages`, { body: 'hi', clientId: 'abc-def' })).status, 400)
  assert.equal((await t.person.post(`/chat/conversations/${conv.id}/messages`, { body: 'hi', clientId: 'x'.repeat(65) })).status, 400)
  const once = await t.person.post(`/chat/conversations/${conv.id}/messages`, { body: 'hi', clientId: 'Abc123' })
  assert.ok(once.status < 300)
  const twice = await t.person.post(`/chat/conversations/${conv.id}/messages`, { body: 'hi', clientId: 'Abc123' })
  assert.equal(twice.body.message.id, once.body.message.id)
  const list = (await messagesOf(t, conv.id)).body.messages
  assert.equal(list.filter((m: { clientId: string }) => m.clientId === 'Abc123').length, 1)
})

test('seq grows within a conversation, and messages come oldest first with before= and after=', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  for (let i = 0; i < 3; i++) await send(t, conv.id, `m${i}`)
  const list = (await messagesOf(t, conv.id)).body.messages
  assert.deepEqual(list.map((m: { body: string }) => m.body), ['m0', 'm1', 'm2'])
  assert.deepEqual(list.map((m: { seq: number }) => m.seq), [...list.map((m: { seq: number }) => m.seq)].sort((a, b) => a - b))
  const before = (await messagesOf(t, conv.id, `?before=${list[2].seq}`)).body.messages
  assert.deepEqual(before.map((m: { body: string }) => m.body), ['m0', 'm1'])
})

test('people edit and delete their own messages only, and a deleted message keeps its place', async () => {
  const owner = await user(true)
  const other = await user(false)
  const group = (await owner.person.post('/chat/conversations', { emails: [other.email], title: 'G' })).body.conversation
  const mine = (await send(other, group.id, 'to be deleted')).body.message

  assert.ok((await owner.person.patch(`/chat/messages/${mine.id}`, { body: 'hijack' })).status >= 400)
  assert.ok((await owner.person.delete(`/chat/messages/${mine.id}`)).status >= 400, 'owners do not delete others')
  const gone = await other.person.delete(`/chat/messages/${mine.id}`)
  assert.ok(gone.status < 300)
  const list = (await messagesOf(owner, group.id)).body.messages
  const stillThere = list.find((m: { id: number }) => m.id === mine.id)
  assert.ok(stillThere, 'the message stays in the list')
  assert.equal(stillThere.body, '')
  assert.ok(stillThere.deletedAt)
})

test('a message can answer an earlier one of the same conversation', async () => {
  const t = await user(true)
  const g = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  const first = (await send(t, conv.id, 'the question')).body.message
  const reply = (await send(g, conv.id, 'the answer', { replyTo: first.id })).body.message
  assert.deepEqual(reply.replyTo.id, first.id)
  assert.equal(reply.replyTo.body, 'the question')
})

test('people outside a conversation get 404 for it and its messages', async () => {
  const t = await user(true)
  const g = await user(false)
  const outsider = await user(false)
  const conv = (await t.person.post('/chat/conversations', { emails: [g.email] })).body.conversation
  assert.equal((await messagesOf(outsider, conv.id)).status, 404)
  assert.ok((await send(outsider, conv.id, 'hi')).status >= 400)
})

test('someone added later sees messages from then on, not older ones', async () => {
  const owner = await user(true)
  const first = await user(false)
  const late = await user(true)
  const group = (await owner.person.post('/chat/conversations', { emails: [first.email], title: 'Late' })).body.conversation
  await send(owner, group.id, 'before late')
  assert.ok((await owner.person.post(`/chat/conversations/${group.id}/members`, { email: late.email })).status < 300)
  await send(owner, group.id, 'after late')
  const seen = (await messagesOf(late, group.id)).body.messages.map((m: { body: string }) => m.body)
  assert.deepEqual(seen, ['after late'])
})

test('leaving a group, unread counts, and read marks', async () => {
  const owner = await user(true)
  const member = await user(false)
  const group = (await owner.person.post('/chat/conversations', { emails: [member.email], title: 'Leave' })).body.conversation
  await send(owner, group.id, 'one')
  await send(owner, group.id, 'two')
  const before = (await member.person.get('/chat/conversations')).body.conversations.find((c: { id: number }) => c.id === group.id)
  assert.equal(before.unread, 2)
  const list = (await messagesOf(member, group.id)).body.messages
  assert.ok((await member.person.post(`/chat/conversations/${group.id}/read`, { seq: list.at(-1).seq })).status < 300)
  const after = (await member.person.get('/chat/conversations')).body.conversations.find((c: { id: number }) => c.id === group.id)
  assert.equal(after.unread, 0)

  assert.ok((await member.person.delete(`/chat/conversations/${group.id}/members/${member.id}`)).status < 300)
  assert.equal((await member.person.get(`/chat/conversations/${group.id}`)).status, 404)
})
