import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: '/tmp/sedim-product-mail.jsonl' } }) })
after(() => app.stop())

test('product signup, permissions, profiles and redaction', async () => {
  const bad = await app.visitor().post('/auth/signup', { email: 'bad@example.com', password: 'correct horse battery' })
  assert.equal(bad.status, 400)
  const team = await app.signUp('team@team.test', { name: 'Taylor', acceptTerms: true })
  const guest = await app.signUp('guest@example.com', { name: 'Gail', acceptTerms: true })
  const other = await app.signUp('other@example.com', { name: 'Ollie', acceptTerms: true })
  assert.deepEqual((await team.get('/me')).body, { id: (await team.get('/auth/session')).body.user.id, email: 'team@team.test', name: 'Taylor', isTeam: true })
  assert.equal((await guest.post('/chat/conversations', { emails: ['other@example.com'] })).status >= 400, true)
  const created = await guest.post('/chat/conversations', { emails: ['team@team.test'] })
  assert.equal(created.status < 300, true)
  assert.deepEqual(created.body.conversation.members.map((m: { name: string }) => m.name).sort(), ['Gail', 'Taylor'])
  const id = created.body.conversation.id
  const message = await guest.post(`/chat/conversations/${id}/messages`, { body: 'Card 4111 1111 1111 1111', clientId: 'one' })
  assert.equal(message.body.message.body, 'Card [card removed]')
  const edited = await guest.patch(`/chat/messages/${message.body.message.id}`, { body: '4111-1111-1111-1111' })
  assert.equal(edited.body.message.body, '[card removed]')
  assert.equal((await other.get(`/chat/conversations/${id}/messages`)).status, 404)
})
