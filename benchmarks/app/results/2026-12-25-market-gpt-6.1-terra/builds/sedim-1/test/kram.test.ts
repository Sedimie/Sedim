import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'
let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp() })
after(() => app.stop())
test('profiles, listings, and chat rules', async () => {
  const visitor = app.visitor()
  assert.equal((await visitor.post('/auth/signup', { email: 'invalid@example.com', password: 'correct horse battery' })).status, 400)
  const alice = await app.signUp('alice@example.com', { displayName: 'Alice', country: 'DE' })
  const bob = await app.signUp('bob@example.com', { displayName: 'Bob', country: 'AT' })
  const charlie = await app.signUp('charlie@example.com', { displayName: 'Charlie', country: 'CH' })
  assert.equal((await alice.get('/me')).body.displayName, 'Alice')
  assert.equal((await alice.post('/chat/conversations', { emails: ['bob@example.com'] })).status >= 400, true)
  const listing = await alice.post('/listings', { title: 'Old chair', priceCents: 500 })
  assert.equal(listing.status, 201)
  assert.equal((await alice.get('/me')).body.forSale, 1)
  const conv = await alice.post('/chat/conversations', { emails: ['bob@example.com'] })
  assert.equal(conv.status < 300, true, JSON.stringify(conv.body))
  const id = conv.body.conversation.id
  assert.equal(conv.body.conversation.members.some((m: any) => m.name === 'Alice'), true)
  assert.equal((await bob.post(`/chat/conversations/${id}/messages`, { body: 'HTTPS://example.com', clientId: '1' })).status >= 400, true)
  const msg = await bob.post(`/chat/conversations/${id}/messages`, { body: 'write to me@example.com', clientId: '2' })
  assert.equal(msg.body.message.body, 'write to [email hidden]')
  assert.equal((await bob.patch(`/chat/messages/${msg.body.message.id}`, { body: 'mail test@example.org' })).body.message.body, 'mail [email hidden]')
  assert.equal((await bob.post(`/chat/conversations/${id}/members`, { email: 'charlie@example.com' })).status >= 400, true)
  assert.equal((await alice.post(`/listings/${listing.body.listing.id}/sold`, {})).status, 200)
  assert.equal((await alice.get('/me')).body.forSale, 0)
  assert.equal((await visitor.get('/listings')).body.listings.length, 0)
  assert.equal((await charlie.post('/chat/conversations', { emails: ['alice@example.com'] })).status < 300, true)
})
