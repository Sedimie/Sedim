import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const PASSWORD = 'correct horse battery'
let app: Awaited<ReturnType<typeof startApp>>
let mailFile: string

before(async () => {
  mailFile = join(mkdtempSync(join(tmpdir(), 'kram-test-')), 'mail.jsonl')
  app = await startApp({ env: { MAIL_FILE: mailFile, DATABASE_URL: `file:${join(mkdtempSync(join(tmpdir(), 'kram-db-')), 'test.db')}` } as Record<string, string> })
})
after(() => app.stop())

let emailCounter = 0
const uniqueEmail = (name: string) => `${name}-${++emailCounter}@kram.test`

/** A visitor signed up with a profile. Returns the visitor and the signup answer. */
async function signUp(displayName: string, country = 'DE') {
  const visitor = app.visitor()
  const email = uniqueEmail(displayName.toLowerCase())
  const res = await visitor.post('/auth/signup', { email, password: PASSWORD, displayName, country })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return { visitor, email, user: res.body.user as { id: string; email: string } }
}

async function sell(visitor: Awaited<ReturnType<typeof signUp>>['visitor'], title: string, priceCents = 1200) {
  const res = await visitor.post('/listings', { title, priceCents })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return res.body.listing as { id: number; title: string; priceCents: number; sellerId: string; sold: boolean }
}

// ── Signup and profile ──────────────────────────────────────────────

test('signup needs a valid displayName and country, and creates nothing when they are wrong', async () => {
  const bad = [
    { displayName: 'A', country: 'DE' },
    { displayName: '   ', country: 'DE' },
    { displayName: 'a'.repeat(31), country: 'DE' },
    { displayName: 'Anna', country: 'FR' },
    { displayName: 'Anna', country: 'de' },
    { country: 'DE' },
    { displayName: 'Anna' },
  ]
  for (const extra of bad) {
    // Refused attempts count toward the limit per address, so each try gets its own address.
    const email = uniqueEmail('strict')
    const res = await app.visitor().post('/auth/signup', { email, password: PASSWORD, ...extra })
    assert.equal(res.status, 400, JSON.stringify(extra))
    // Nothing was created: the same address can still sign up with good data.
    const ok = await app.visitor().post('/auth/signup', { email, password: PASSWORD, displayName: 'Anna', country: 'AT' })
    assert.equal(ok.status, 201, JSON.stringify(extra))
  }
})

test('signup with 2 to 30 characters and DE, AT or CH works', async () => {
  for (const country of ['DE', 'AT', 'CH']) {
    await signUp('Ok' + country, country)
  }
  await signUp('Zo', 'DE') // two characters
  await signUp('x'.repeat(30), 'CH') // thirty characters
})

test('GET /me answers the profile and the number of unsold listings, 401 when signed out', async () => {
  const anon = await app.visitor().get('/me')
  assert.equal(anon.status, 401)

  const { visitor, user } = await signUp('Berta', 'AT')
  let me = await visitor.get('/me')
  assert.equal(me.status, 200)
  assert.deepEqual(me.body, { id: user.id, displayName: 'Berta', country: 'AT', forSale: 0 })

  await sell(visitor, 'Vintage lamp')
  me = await visitor.get('/me')
  assert.equal(me.body.forSale, 1)
})

test('signup over an existing email answers 409', async () => {
  const { email } = await signUp('Dup')
  const res = await app.visitor().post('/auth/signup', { email, password: PASSWORD, displayName: 'Dup', country: 'DE' })
  assert.equal(res.status, 409)
})

// ── Listings ────────────────────────────────────────────────────────

test('POST /listings needs a sign-in, and refuses bad titles and prices with 400', async () => {
  const anon = await app.visitor().post('/listings', { title: 'Bike', priceCents: 100 })
  assert.equal(anon.status, 401)

  const { visitor } = await signUp('Carl')
  const bad: Array<Record<string, unknown>> = [
    { title: 'Hi', priceCents: 100 },
    { title: '    ', priceCents: 100 },
    { title: 'x'.repeat(81), priceCents: 100 },
    { title: 42, priceCents: 100 },
    { title: 'Bike' },
    { title: 'Bike', priceCents: 0 },
    { title: 'Bike', priceCents: -5 },
    { title: 'Bike', priceCents: 1.5 },
    { title: 'Bike', priceCents: '100' },
  ]
  for (const body of bad) {
    const res = await visitor.post('/listings', body)
    assert.equal(res.status, 400, JSON.stringify(body))
  }
  const ok = await visitor.post('/listings', { title: 'x'.repeat(80), priceCents: 1 })
  assert.equal(ok.status, 201)
})

test('a created listing has the agreed shape, and GET /listings works without sign-in, newest first', async () => {
  const { visitor, user } = await signUp('Dora')
  const first = await sell(visitor, 'Old bookshelf', 5000)
  assert.deepEqual(Object.keys(first).sort(), ['id', 'priceCents', 'sellerId', 'sold', 'title'])
  assert.equal(first.sellerId, user.id)
  assert.equal(first.sold, false)
  const second = await sell(visitor, 'New desk', 9000)

  const res = await app.visitor().get('/listings')
  assert.equal(res.status, 200)
  const ids = res.body.listings.map((l: { id: number }) => l.id)
  assert.ok(ids.indexOf(second.id) < ids.indexOf(first.id), 'newest should come first')
})

test('only the seller can mark a listing sold, and sold ones leave the list', async () => {
  const { visitor: seller } = await signUp('Emil')
  const { visitor: other } = await signUp('Frida')
  const listing = await sell(seller, 'Road bike')

  assert.equal((await app.visitor().post(`/listings/${listing.id}/sold`)).status, 401)
  const notMine = await other.post(`/listings/${listing.id}/sold`)
  assert.ok(notMine.status >= 400 && notMine.status < 500)
  assert.equal((await other.post('/listings/999999/sold')).status, 404)

  const done = await seller.post(`/listings/${listing.id}/sold`)
  assert.equal(done.status, 200)

  const list = await app.visitor().get('/listings')
  assert.ok(!list.body.listings.some((l: { id: number }) => l.id === listing.id))
  const me = await seller.get('/me')
  assert.equal(me.body.forSale, 0)
})

// ── Chat rules ──────────────────────────────────────────────────────

test('two people without any listing cannot get in touch, but one listing opens the way', async () => {
  const { visitor: a, user: userA } = await signUp('Gina')
  const { visitor: b, user: userB } = await signUp('Hugo')

  const refused = await a.post('/chat/conversations', { emails: [await emailOf(b)] })
  assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.body))

  await sell(b, 'Telescope')
  const allowed = await a.post('/chat/conversations', { emails: [await emailOf(b)] })
  assert.ok(allowed.status >= 200 && allowed.status < 300, JSON.stringify(allowed.body))
  assert.ok(userA.id && userB.id)
})

test('an owner can only add people who may talk to them', async () => {
  const { visitor: ana, user: anaUser } = await signUp('Pia')
  await sell(ana, 'Desk')
  const { visitor: ben } = await signUp('Quim') // no listing
  const { visitor: cy } = await signUp('Rosa') // no listing

  // Quim has no listing, Rosa has none either: they may not be put in one group.
  const refusedStart = await ben.post('/chat/conversations', { emails: [await emailOf(anaUser.email), await emailOf(cy)], title: 'Desk' })
  assert.ok(refusedStart.status >= 400 && refusedStart.status < 500, JSON.stringify(refusedStart.body))

  // Quim and Pia: Pia has a listing, so the group starts and Quim owns it.
  const group = await ben.post('/chat/conversations', { emails: [anaUser.email], title: 'Desk deal' })
  assert.ok(group.status >= 200 && group.status < 300, JSON.stringify(group.body))
  const id = group.body.conversation.id

  // Quim adds Rosa, who has no listing: refused.
  const refusedAdd = await ben.post(`/chat/conversations/${id}/members`, { email: await emailOf(cy) })
  assert.ok(refusedAdd.status >= 400 && refusedAdd.status < 500, JSON.stringify(refusedAdd.body))
})

test('a sold listing still opens chats', async () => {
  const { visitor: seller } = await signUp('Ivo')
  const { visitor: buyer } = await signUp('Jana')
  const listing = await sell(seller, 'Sofa')
  await seller.post(`/listings/${listing.id}/sold`)

  const res = await buyer.post('/chat/conversations', { emails: [await emailOf(seller)] })
  assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body))
})

test('members are shown with their displayName', async () => {
  const { visitor: seller } = await signUp('Kurt')
  const { visitor: buyer } = await signUp('Lena')
  await sell(seller, 'Guitar')
  const res = await buyer.post('/chat/conversations', { emails: [await emailOf(seller)] })
  const names = res.body.conversation.members.map((m: { name: string }) => m.name).sort()
  assert.deepEqual(names, ['Kurt', 'Lena'])
})

test('chat needs a sign-in', async () => {
  assert.equal((await app.visitor().get('/chat/conversations')).status, 401)
})

test('emails in messages are hidden, new and edited, and links are refused', async () => {
  const { visitor: seller } = await signUp('Max')
  const { visitor: buyer } = await signUp('Nina')
  await sell(seller, 'Chair')
  const conv = (await buyer.post('/chat/conversations', { emails: [await emailOf(seller)] })).body.conversation

  const sent = await buyer.post(`/chat/conversations/${conv.id}/messages`, {
    body: 'Write to Some.One+tag@Example.co.uk or call me',
    clientId: 'msg-0001',
  })
  assert.ok(sent.status >= 200 && sent.status < 300, JSON.stringify(sent.body))
  assert.equal(sent.body.message.body, 'Write to [email hidden] or call me')

  for (const body of ['see HTTPS://evil.example', 'http://x.de', 'look at https://kram.test/listing']) {
    const res = await buyer.post(`/chat/conversations/${conv.id}/messages`, { body, clientId: `link-${body.length}` })
    assert.ok(res.status >= 400 && res.status < 500, body)
  }

  const edited = await buyer.patch(`/chat/messages/${sent.body.message.id}`, { body: 'new mail: a@b.de' })
  assert.equal(edited.body.message.body, 'new mail: [email hidden]')
  const editedLink = await buyer.patch(`/chat/messages/${sent.body.message.id}`, { body: 'https://x.de' })
  assert.ok(editedLink.status >= 400 && editedLink.status < 500)
})

test('messages are at most 2,000 characters', async () => {
  const { visitor: seller } = await signUp('Oskar')
  const { visitor: buyer } = await signUp('Paula')
  await sell(seller, 'Lamp')
  const conv = (await buyer.post('/chat/conversations', { emails: [await emailOf(seller)] })).body.conversation
  const ok = await buyer.post(`/chat/conversations/${conv.id}/messages`, { body: 'a'.repeat(2000), clientId: 'len-ok' })
  assert.ok(ok.status >= 200 && ok.status < 300)
  const tooLong = await buyer.post(`/chat/conversations/${conv.id}/messages`, { body: 'a'.repeat(2001), clientId: 'len-long' })
  assert.ok(tooLong.status >= 400 && tooLong.status < 500)
})

// ── Email flows ─────────────────────────────────────────────────────

test('password reset mails a link and the new password works', async () => {
  const { visitor, email } = await signUp('Quinn')
  const requested = await app.visitor().post('/auth/password-reset/request', { email })
  assert.equal(requested.status, 200)
  assert.ok(existsSync(mailFile), 'mail file should exist')
  const mails = readFileSync(mailFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const mail = mails.filter((m) => m.to === email).at(-1)
  const token = /token=([^\s"&]+)/.exec(mail.text)?.[1]
  assert.ok(token, 'mail should carry token=')

  const confirmed = await app.visitor().post('/auth/password-reset/confirm', { token, password: 'a brand new secret' })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
  assert.equal((await visitor.get('/auth/session')).status, 401)

  const login = await app.visitor().post('/auth/login', { email, password: 'a brand new secret' })
  assert.equal(login.status, 200)
  assert.equal(login.body.user.email, email)
})

test('two-factor cannot be turned on before the email address is confirmed', async () => {
  const { visitor } = await signUp('Rolf')
  const setup = await visitor.post('/auth/totp/setup', {})
  assert.equal(setup.status, 400)
  assert.equal(setup.body.error, 'email-unverified')
})

test('two-factor: verify the email, enable TOTP, then log in with a code or a backup code', async () => {
  const { visitor, email } = await signUp('Tara')

  const requested = await visitor.post('/auth/verify-email/request', {})
  assert.equal(requested.status, 200)
  const mail = readFileSync(mailFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.to === email).at(-1)
  const token = /token=([^\s"&]+)/.exec(mail.text)?.[1]
  assert.ok(token, 'verification mail should carry token=')
  // The link is opened in the browser, where the visitor is signed in.
  const opened = await visitor.get(`/auth/verify-email?token=${token}`)
  assert.equal(opened.status, 302)

  const setup = await visitor.post('/auth/totp/setup', {})
  assert.equal(setup.status, 200, JSON.stringify(setup.body))
  const { secret, setupToken } = setup.body as { secret: string; setupToken: string }
  const enabled = await visitor.post('/auth/totp/enable', { setupToken, code: totpAt(secret, currentStep()) })
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body))
  const backup: string = enabled.body.backupCodes[0]

  // Login now stops at the second step and does not sign in.
  const login = app.visitor()
  const first = await login.post('/auth/login', { email, password: PASSWORD })
  assert.equal(first.status, 200)
  assert.equal(first.body.requiresTotp, true)
  assert.equal((await login.get('/auth/session')).status, 401)

  // The code of the next 30 seconds: the one just used for enabling cannot be used again.
  const wrong = await login.post('/auth/totp/verify', { code: '000000' })
  assert.equal(wrong.status, 401)
  const right = await login.post('/auth/totp/verify', { code: totpAt(secret, currentStep(1)) })
  assert.equal(right.status, 200, JSON.stringify(right.body))
  assert.equal(right.body.user.email, email)
  assert.equal((await login.get('/auth/session')).status, 200)

  // A backup code also finishes a login, once.
  await login.post('/auth/logout', {})
  const again = app.visitor()
  assert.equal((await again.post('/auth/login', { email, password: PASSWORD })).body.requiresTotp, true)
  const viaBackup = await again.post('/auth/totp/backup', { code: backup })
  assert.equal(viaBackup.status, 200, JSON.stringify(viaBackup.body))
  await again.post('/auth/logout', {})
  const third = app.visitor()
  assert.equal((await third.post('/auth/login', { email, password: PASSWORD })).body.requiresTotp, true)
  assert.equal((await third.post('/auth/totp/backup', { code: backup })).status, 401)
})

test('the CSRF token is handed out at GET /auth/csrf-token', async () => {
  const res = await app.visitor().get('/auth/csrf-token')
  assert.equal(res.status, 200)
  assert.equal(typeof res.body.token, 'string')
})

test('logout answers 200 and ends the session', async () => {
  const { visitor } = await signUp('Sina')
  assert.equal((await visitor.get('/auth/session')).status, 200)
  assert.equal((await visitor.post('/auth/logout', {})).status, 200)
  assert.equal((await visitor.get('/auth/session')).status, 401)
})

// RFC 6238 TOTP, SHA-1, 6 digits, 30 seconds, for the test's own sign-in.
function totpAt(base32Secret: string, step: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const key: number[] = []
  let bits = 0
  let value = 0
  for (const ch of base32Secret.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(ch)
    if (index < 0) continue
    value = ((value << 5) | index) & 0xffffff
    bits += 5
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', Buffer.from(key)).update(counter).digest()
  const offset = digest[digest.length - 1]! & 0x0f
  const code =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!
  return String(code % 1_000_000).padStart(6, '0')
}

const currentStep = (offset = 0) => Math.floor(Date.now() / 1000 / 30) + offset

// The address of a signed-up visitor, from its session.
async function emailOf(visitor: { get: (path: string) => Promise<{ body: any }> } | string): Promise<string> {
  if (typeof visitor === 'string') return visitor
  const session = await visitor.get('/auth/session')
  return session.body.user.email as string
}
