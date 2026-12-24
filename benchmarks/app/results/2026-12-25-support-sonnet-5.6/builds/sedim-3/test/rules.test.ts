import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { removeCards } from '../src/cards'
import { startApp } from '../src/sedim/testing'

const mailFile = join(tmpdir(), `mail-${process.pid}.jsonl`)
const mails = () => readFileSync(mailFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

let app: Awaited<ReturnType<typeof startApp>>
before(async () => {
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile, APP_URL: '' } })
})
after(async () => {
  await app.stop()
  rmSync(mailFile, { force: true })
})

const signUp = (email: string, name: string) => app.signUp(email, { name, acceptTerms: true })
const refused = (res: { status: number }) => assert.ok(res.status >= 400 && res.status < 500, String(res.status))
const ok = (res: { status: number }) => assert.ok(res.status >= 200 && res.status < 300, String(res.status))

test('card numbers', () => {
  const x = '[card removed]'
  assert.equal(removeCards('4111111111111111'), x)
  assert.equal(removeCards('a 4111 1111-1111 1111.'), `a ${x}.`)
  assert.equal(removeCards('4111 1111 1111 1111 1227'), `${x} 1227`)
  assert.equal(removeCards('4111111111111111 4111111111111111'), `${x} ${x}`)
  assert.equal(removeCards('1234567890123'), x)
  for (const kept of ['123456789012', '12345678901234567890', 'call 555-1234']) assert.equal(removeCards(kept), kept)
})

test('signup rules, welcome mail, /me, reset link, two-factor setup', async () => {
  const bad = [
    { acceptTerms: true },
    { name: ' ', acceptTerms: true },
    { name: 'x'.repeat(61), acceptTerms: true },
    { name: 'A' },
    { name: 'A', acceptTerms: 'true' },
  ]
  for (const [i, extra] of bad.entries()) {
    const res = await app.visitor().post('/auth/signup', { email: `no${i}@x.io`, password: 'long enough', ...extra })
    assert.equal(res.status, 400, JSON.stringify(extra))
  }
  const ann = await signUp('ann@team.test', 'Ann')
  const me = (await ann.get('/me')).body
  assert.deepEqual([me.email, me.name, me.isTeam], ['ann@team.test', 'Ann', true])
  assert.equal((await app.visitor().get('/me')).status, 401)
  assert.equal((await app.visitor().get('/chat/conversations')).status, 401)
  const sent = mails().filter((m) => m.to === 'ann@team.test')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].subject, 'Welcome')
  assert.match(sent[0].text, /Ann/)
  const again = { email: 'ann@team.test', password: 'long enough', name: 'B', acceptTerms: true }
  assert.equal((await app.visitor().post('/auth/signup', again)).status, 409)
  assert.equal((await app.visitor().post('/auth/password-reset/request', { email: 'ann@team.test' })).status, 200)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.match(mails().at(-1).text, /https?:\/\/\S+token=/)
  assert.equal((await ann.post('/auth/totp/setup', {})).status, 200)
})

test('who may talk to whom, and messages', async () => {
  const tom = await signUp('tom@team.test', 'Tom')
  const gil = await signUp('gil@guest.io', 'Gil')
  const gus = await signUp('gus@guest.io', 'Gus')
  await signUp('sub@a.team.test', 'Sub')
  const start = (who: typeof tom, emails: string[], title?: string) => who.post('/chat/conversations', { emails, title })

  refused(await start(gil, ['gus@guest.io']))
  refused(await start(gil, ['sub@a.team.test']))
  refused(await start(gil, ['tom@team.test', 'gus@guest.io'], 'g'))
  refused(await start(tom, ['gil@guest.io', 'gus@guest.io'])) // group without title

  const own = (await start(gil, ['tom@team.test'], 'mine')).body.conversation
  refused(await gil.post(`/chat/conversations/${own.id}/members`, { email: 'gus@guest.io' }))

  const group = (await start(tom, ['gil@guest.io', 'gus@guest.io'], 'all')).body.conversation
  assert.deepEqual(group.members.map((m: { name: string }) => m.name).sort(), ['Gil', 'Gus', 'Tom'])
  const path = `/chat/conversations/${group.id}/messages`
  refused(await gil.post(path, { body: '', clientId: 'e' }))
  refused(await gil.post(path, { body: 'x'.repeat(1001), clientId: 'long' }))
  ok(await gil.post(path, { body: 'x'.repeat(1000), clientId: 'max' }))
  const first = (await gil.post(path, { body: 'pay 4111 1111 1111 1111', clientId: 'a1' })).body.message
  assert.equal(first.body, 'pay [card removed]')
  assert.equal((await gil.post(path, { body: 'pay 4111 1111 1111 1111', clientId: 'a1' })).body.message.id, first.id)
  const edited = await gil.patch(`/chat/messages/${first.id}`, { body: '4111-1111-1111-1111' })
  assert.equal(edited.body.message.body, '[card removed]')
  const reply = (await gus.post(path, { body: 'ok', clientId: 'b1', replyTo: first.id })).body.message
  assert.equal(reply.replyTo.id, first.id)
  refused(await tom.delete(`/chat/messages/${first.id}`)) // group owner, but not the author
  ok(await gil.delete(`/chat/messages/${first.id}`))
  const list = (await gus.get(path)).body.messages
  const gone = list.find((m: { id: string }) => m.id === first.id)
  assert.equal(gone.body, '')
  assert.ok(gone.deletedAt)
  assert.ok(!list.find((m: { id: string }) => m.id === reply.id).replyTo.body)
  const gusId = (await gus.get('/me')).body.id
  ok(await gus.delete(`/chat/conversations/${group.id}/members/${gusId}`))
})
