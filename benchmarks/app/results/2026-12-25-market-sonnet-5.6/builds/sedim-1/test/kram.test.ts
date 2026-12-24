import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { startApp, type Person } from '../src/sedim/testing'
import { hideEmails } from '../src/text'

const mailFile = path.join(mkdtempSync(path.join(tmpdir(), 'kram-mail-')), 'mail.jsonl')
let app: Awaited<ReturnType<typeof startApp>>
before(async () => { app = await startApp({ env: { MAIL_FILE: mailFile } }) })
after(() => app.stop())

const join = (email: string, displayName: string) => app.signUp(email, { displayName, country: 'DE' })
const sell = (who: Person) => who.post('/listings', { title: 'Old bike', priceCents: 5000 })

function totp(secret: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...secret.replace(/=+$/, '')].map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hash = createHmac('sha1', key).update(counter).digest()
  return String((hash.readUInt32BE(hash[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

test('email addresses are hidden', () => {
  for (const email of ['a@b.de', "Jürgen.O'Neil+x@müller-shop.co.at", '"j d"@x.ch', 'a@[10.0.0.1]']) {
    assert.equal(hideEmails(`write ${email}, ok`), 'write [email hidden], ok', email)
  }
  assert.equal(hideEmails('mailto:a@b.de.'), 'mailto:[email hidden].')
  assert.equal(hideEmails('meet @ 5, 3@2'), 'meet @ 5, 3@2')
})

test('signup needs a name and a country, and creates nothing otherwise', async () => {
  const account = { email: 'new@x.de', password: 'correct horse battery' }
  for (const more of [{ country: 'DE' }, { displayName: '   ', country: 'DE' }, { displayName: 'x'.repeat(31), country: 'DE' }, { displayName: 'Nina', country: 'FR' }]) {
    assert.equal((await app.visitor().post('/auth/signup', { ...account, ...more })).status, 400)
  }
  const made = await app.visitor().post('/auth/signup', { ...account, displayName: 'Nina', country: 'AT' })
  assert.equal(made.status, 201)
  assert.equal((await app.visitor().post('/auth/signup', { ...account, displayName: 'Nina', country: 'AT' })).status, 409)
})

test('listings and /me', async () => {
  const sam = await join('sam@x.de', 'Sam')
  const eve = await join('eve@x.de', 'Eve')
  assert.equal((await app.visitor().get('/me')).status, 401)
  assert.equal((await app.visitor().post('/listings', { title: 'Old bike', priceCents: 1 })).status, 401)
  for (const bad of [{ title: 'ab', priceCents: 1 }, { title: 'Lamp', priceCents: 0 }, { title: 'Lamp', priceCents: 1.5 }, { title: 'Lamp', priceCents: '5' }]) {
    assert.equal((await sam.post('/listings', bad)).status, 400)
  }
  const first = (await sell(sam)).body.listing
  const second = (await sell(sam)).body.listing
  assert.deepEqual(Object.keys(first).sort(), ['id', 'priceCents', 'sellerId', 'sold', 'title'])
  assert.deepEqual((await app.visitor().get('/listings')).body.listings.map((l: { id: string }) => l.id), [second.id, first.id])
  assert.equal((await eve.post(`/listings/${first.id}/sold`)).status, 403)
  assert.equal((await sam.post(`/listings/${first.id}/sold`)).status, 200)
  assert.equal((await sam.get('/me')).body.forSale, 1)
  assert.equal((await app.visitor().get('/listings')).body.listings.length, 1)
})

test('chat rules', async () => {
  const ann = await join('ann@x.de', 'Ann')
  const bob = await join('bob@x.de', 'Bob')
  const cat = await join('cat@x.de', 'Cat')
  assert.equal((await ann.post('/chat/conversations', { emails: ['bob@x.de'] })).status, 404)
  const listing = (await sell(bob)).body.listing
  await bob.post(`/listings/${listing.id}/sold`)
  const { conversation } = (await ann.post('/chat/conversations', { emails: ['bob@x.de'] })).body
  assert.deepEqual(conversation.members.map((m: { name: string }) => m.name).sort(), ['Ann', 'Bob'])
  assert.equal((await bob.post('/chat/conversations', { emails: ['ann@x.de'] })).body.conversation.id, conversation.id)

  const url = `/chat/conversations/${conversation.id}/messages`
  const sent = (await ann.post(url, { body: 'mail me: ann@x.de', clientId: 'a1' })).body.message
  assert.equal(sent.body, 'mail me: [email hidden]')
  assert.equal((await ann.post(url, { body: 'mail me: ann@x.de', clientId: 'a1' })).body.message.id, sent.id)
  assert.equal((await ann.post(url, { body: 'see HtTpS://x.de', clientId: 'a2' })).status, 403)
  assert.equal((await ann.post(url, { body: '🚲'.repeat(2000), clientId: 'a3' })).status, 200)
  assert.equal((await ann.post(url, { body: 'x'.repeat(2001), clientId: 'a4' })).status, 413)
  assert.equal((await ann.patch(`/chat/messages/${sent.id}`, { body: 'b@c.de' })).body.message.body, '[email hidden]')
  assert.equal((await ann.patch(`/chat/messages/${sent.id}`, { body: 'http://c.de' })).status, 403)

  // a group owner may not delete what others wrote
  const group = (await bob.post('/chat/conversations', { emails: ['ann@x.de'], title: 'Deal' })).body.conversation
  const theirs = (await ann.post(`/chat/conversations/${group.id}/messages`, { body: 'hi', clientId: 'g1' })).body.message
  assert.equal((await bob.delete(`/chat/messages/${theirs.id}`)).status, 403)
  assert.equal((await ann.delete(`/chat/messages/${theirs.id}`)).body.message.body, '')
  assert.equal((await bob.post(`/chat/conversations/${group.id}/members`, { email: 'cat@x.de' })).status, 200)
  assert.deepEqual((await cat.get(`/chat/conversations/${group.id}/messages`)).body.messages, [])
})

test('two-factor without a confirmed address, and password reset', async () => {
  const tom = await join('tom@x.de', 'Tom')
  const setup = await tom.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.match(setup.body.secret, /^[A-Z2-7]+=*$/)
  assert.equal((await tom.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: 'nope00' })).status, 400)
  const enabled = await tom.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totp(setup.body.secret) })
  assert.equal(enabled.status, 200)

  const again = app.visitor()
  const login = await again.post('/auth/login', { email: 'tom@x.de', password: 'correct horse battery' })
  assert.deepEqual(login.body, { requiresTotp: true })
  assert.equal((await again.get('/me')).status, 401)
  assert.equal((await again.post('/auth/totp/backup', { code: enabled.body.backupCodes[0] })).status, 200)
  assert.equal((await again.get('/me')).status, 200)

  assert.equal((await app.visitor().post('/auth/password-reset/request', { email: 'tom@x.de' })).status, 200)
  await new Promise(resolve => setTimeout(resolve, 300))
  const mail = JSON.parse(readFileSync(mailFile, 'utf8').trim().split('\n').at(-1)!)
  const token = /token=([\w-]+)/.exec(mail.text)![1]
  assert.equal((await app.visitor().post('/auth/password-reset/confirm', { token, password: 'a new long password' })).status, 200)
  assert.equal((await again.get('/me')).status, 401)
})

test('errors are JSON', async () => {
  assert.deepEqual((await app.visitor().get('/nothing')).body, { error: 'not-found' })
})
