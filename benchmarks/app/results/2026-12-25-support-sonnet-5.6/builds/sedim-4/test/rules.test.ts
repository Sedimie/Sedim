import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { removeCards } from '../src/cards'
import { startApp } from '../src/sedim/testing'

const MAIL_FILE = join(tmpdir(), `mail-${process.pid}.jsonl`)
let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp({ env: { TEAM_DOMAIN: 'team.io', MAIL_FILE } }) })
after(() => app.stop())

const register = (email: string, name: string) => app.signUp(email, { name, acceptTerms: true })
const mails = () => readFileSync(MAIL_FILE, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

test('signup needs a name and accepted terms, and sends one welcome email', async () => {
  const bad = [{ acceptTerms: true }, { name: ' ', acceptTerms: true }, { name: 'x'.repeat(61), acceptTerms: true }, { name: 'A' }, { name: 'A', acceptTerms: 'true' }]
  for (const [i, extra] of bad.entries()) {
    const res = await app.visitor().post('/auth/signup', { email: `bad${i}@x.io`, password: 'long enough', ...extra })
    assert.equal(res.status, 400)
  }
  const ann = await register('ann@team.io', 'Ann')
  const me = (await ann.get('/me')).body
  assert.deepEqual([me.name, me.email, me.isTeam], ['Ann', 'ann@team.io', true])
  assert.equal(mails().filter((m) => m.to === 'ann@team.io' && m.subject === 'Welcome' && m.text.includes('Ann')).length, 1)
  assert.equal((await app.visitor().get('/me')).status, 401)
})

test('guests reach only the team', async () => {
  const tom = await register('tom@team.io', 'Tom')
  const gus = await register('gus@guest.io', 'Gus')
  await register('gil@guest.io', 'Gil')
  await register('sub@a.team.io', 'Sub')
  const open = (who: typeof tom, emails: string[], title?: string) => who.post('/chat/conversations', { emails, title })
  assert.ok((await open(gus, ['gil@guest.io'])).status >= 400)
  assert.ok((await open(gus, ['sub@a.team.io'])).status >= 400)
  assert.ok((await open(gus, ['tom@team.io', 'gil@guest.io'], 'g')).status >= 400)
  const group = await open(gus, ['tom@team.io'], 'g')
  assert.ok(group.status < 300)
  assert.ok((await gus.post(`/chat/conversations/${group.body.conversation.id}/members`, { email: 'gil@guest.io' })).status >= 400)
  assert.ok((await open(tom, ['gus@guest.io', 'gil@guest.io'], 'all')).status < 300)
  assert.ok((await open(tom, ['gus@guest.io', 'gil@guest.io'])).status >= 400, 'a group needs a title')
  const direct = await open(gus, ['tom@team.io'])
  assert.equal((await open(tom, ['gus@guest.io'])).body.conversation.id, direct.body.conversation.id)
  assert.deepEqual(direct.body.conversation.members.map((m: { name: string }) => m.name).sort(), ['Gus', 'Tom'])
  assert.doesNotMatch(JSON.stringify(direct.body.conversation), /gus@|tom@/)
})

test('messages: length, cards, edits, deletes', async () => {
  const eve = await register('eve@team.io', 'Eve')
  const max = await register('max@team.io', 'Max')
  const { id } = (await eve.post('/chat/conversations', { emails: ['max@team.io'], title: 't' })).body.conversation
  const url = `/chat/conversations/${id}/messages`
  assert.ok((await eve.post(url, { body: '', clientId: 'a' })).status >= 400)
  assert.ok((await eve.post(url, { body: 'x'.repeat(1001), clientId: 'b' })).status >= 400)
  assert.ok((await eve.post(url, { body: 'x'.repeat(1000), clientId: 'c' })).status < 300)
  const sent = (await max.post(url, { body: 'pay 4111-1111 1111-1111 now', clientId: 'd'.repeat(64) })).body.message
  assert.equal(sent.body, 'pay [card removed] now')
  const edited = await max.patch(`/chat/messages/${sent.id}`, { body: '4111111111111' })
  assert.equal(edited.body.message.body, '[card removed]')
  assert.ok((await eve.delete(`/chat/messages/${sent.id}`)).status >= 400, 'the owner cannot delete for others')
  assert.ok((await max.delete(`/chat/messages/${sent.id}`)).status < 300)
  const last = (await eve.get(url)).body.messages.at(-1)
  assert.equal(last.body, '')
  assert.ok(last.deletedAt)
})

test('card numbers', () => {
  const gone = ['4111111111111', '4111111111111111', '1234567890123456789', '4111 - 1111 - 1111 - 1111', '3782 822463 10005']
  for (const card of gone) assert.equal(removeCards(`a ${card} b`), 'a [card removed] b')
  for (const kept of ['411111111111', '12345678901234567890', 'call 555-1234']) assert.equal(removeCards(kept), kept)
  assert.doesNotMatch(removeCards('4111 1111 1111 1111 12 25'), /1111/)
  assert.doesNotMatch(removeCards('1234 5678 4111 1111 1111 1111'), /\d{4}/)
  assert.equal(removeCards('4111111111111111 4222222222222'), '[card removed] [card removed]')
})
