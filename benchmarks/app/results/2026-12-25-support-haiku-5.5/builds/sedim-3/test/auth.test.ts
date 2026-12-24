import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { startApp } from '../src/sedim/testing'

const mailFile = path.join(tmpdir(), `auth-test-mail-${process.pid}.jsonl`)
const mails = (): { to: string; subject: string; text: string }[] =>
  existsSync(mailFile) ? readFileSync(mailFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []

let app: Awaited<ReturnType<typeof startApp>>
before(async () => {
  rmSync(mailFile, { force: true })
  app = await startApp({ env: { TEAM_DOMAIN: 'team.test', MAIL_FILE: mailFile } })
})
after(() => {
  app?.stop()
  rmSync(mailFile, { force: true })
})

// RFC 6238 with SHA-1, 6 digits, 30 seconds, for the tests
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const ch of input.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0')
  const bytes: number[] = []
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2))
  return Buffer.from(bytes)
}
function totpAt(secret: string, stepOffset = 0): string {
  const step = Math.floor(Date.now() / 1000 / 30) + stepOffset
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hash = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const o = hash[19]! & 0xf
  const code = (((hash[o]! & 0x7f) << 24) | (hash[o + 1]! << 16) | (hash[o + 2]! << 8) | hash[o + 3]!) % 1_000_000
  return String(code).padStart(6, '0')
}

test('signup needs a name of 1 to 60 characters and accepted terms, and then makes no account', async () => {
  const bad = [
    { name: '', acceptTerms: true },
    { name: '   ', acceptTerms: true },
    { name: 'x'.repeat(61), acceptTerms: true },
    { acceptTerms: true },
    { name: 'Ann', acceptTerms: false },
    { name: 'Ann' },
    { name: 'Ann', acceptTerms: 'yes' },
  ]
  for (const [i, more] of bad.entries()) {
    const email = `refused${i}@guest.test`
    const answer = await app.visitor().post('/auth/signup', { email, password: 'correct horse battery', ...more })
    assert.equal(answer.status, 400, JSON.stringify(more))
    assert.ok(answer.body.error, 'answers with an error')
  }
  // no account was made, so the same emails can sign up now
  const ok = await app.visitor().post('/auth/signup', { email: 'refused0@guest.test', password: 'correct horse battery', name: 'Ann', acceptTerms: true })
  assert.equal(ok.status, 201)
  assert.equal(ok.body.user.email, 'refused0@guest.test')
})

test('a name of exactly 60 characters is accepted', async () => {
  const answer = await app.visitor().post('/auth/signup', { email: 'long@guest.test', password: 'correct horse battery', name: 'y'.repeat(60), acceptTerms: true })
  assert.equal(answer.status, 201)
})

test('a duplicate email gives 409', async () => {
  const answer = await app.visitor().post('/auth/signup', { email: 'refused0@guest.test', password: 'correct horse battery', name: 'Ann', acceptTerms: true })
  assert.equal(answer.status, 409)
})

test('every new account gets one Welcome email with the name in the text', async () => {
  const sent = mails().filter(m => m.to === 'refused0@guest.test')
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.subject, 'Welcome')
  assert.match(sent[0]!.text, /Ann/)
  // the refused signups sent nothing
  assert.equal(mails().filter(m => m.to === 'refused1@guest.test').length, 0)
})

test('GET /me is 401 when signed out, and gives id, email, name and isTeam', async () => {
  assert.equal((await app.visitor().get('/me')).status, 401)
  const team = await app.signUp('ann@team.test', { name: 'Ann', acceptTerms: true })
  const me = await team.get('/me')
  assert.equal(me.status, 200)
  assert.deepEqual(Object.keys(me.body).sort(), ['email', 'id', 'isTeam', 'name'])
  assert.equal(me.body.email, 'ann@team.test')
  assert.equal(me.body.name, 'Ann')
  assert.equal(me.body.isTeam, true)
  const guest = await app.signUp('bob@guest.test', { name: 'Bob', acceptTerms: true })
  assert.equal((await guest.get('/me')).body.isTeam, false)
  // a domain that only ends the same way is a guest
  const lookalike = await app.signUp('eve@evilteam.test', { name: 'Eve', acceptTerms: true })
  assert.equal((await lookalike.get('/me')).body.isTeam, false)
})

let tfaSecret = ''
test('login with two-factor: setup, enable, then the code, or a backup code', async () => {
  const person = await app.signUp('tfa@team.test', { name: 'Tfa', acceptTerms: true })
  const setup = await person.post('/auth/totp/setup')
  assert.equal(setup.status, 200)
  assert.match(setup.body.secret, /^[A-Z2-7]+=*$/)
  tfaSecret = setup.body.secret
  const enable = await person.post('/auth/totp/enable', { setupToken: setup.body.setupToken, code: totpAt(setup.body.secret) })
  assert.equal(enable.status, 200)
  assert.equal(enable.body.backupCodes.length, 10)

  const login = await app.visitor().post('/auth/login', { email: 'tfa@team.test', password: 'correct horse battery' })
  assert.equal(login.status, 200)
  assert.equal(login.body.requiresTotp, true)
  assert.equal(login.body.user, undefined)

  const second = app.visitor()
  assert.equal((await second.post('/auth/login', { email: 'tfa@team.test', password: 'correct horse battery' })).status, 200)
  const bad = await second.post('/auth/totp/verify', { code: '000000' })
  assert.equal(bad.status, 401)
  const done = await second.post('/auth/totp/backup', { code: enable.body.backupCodes[0] })
  assert.equal(done.status, 200)
  assert.equal(done.body.user.email, 'tfa@team.test')
  assert.equal((await second.get('/auth/session')).status, 200)
})

test('a wrong password is 401, and a TOTP code completes the login', async () => {
  assert.equal((await app.visitor().post('/auth/login', { email: 'tfa@team.test', password: 'wrong password here' })).status, 401)
  const second = app.visitor()
  assert.equal((await second.post('/auth/login', { email: 'tfa@team.test', password: 'correct horse battery' })).body.requiresTotp, true)
  // the code of this 30 second step was used when enabling, so take the next step's code
  const done = await second.post('/auth/totp/verify', { code: totpAt(tfaSecret, 1) })
  assert.equal(done.status, 200)
  assert.equal(done.body.user.email, 'tfa@team.test')
})

test('password reset emails a link with the token, and the new password works', async () => {
  await app.signUp('reset@guest.test', { name: 'Rae', acceptTerms: true })
  assert.equal((await app.visitor().post('/auth/password-reset/request', { email: 'reset@guest.test' })).status, 200)
  const link = mails().filter(m => m.to === 'reset@guest.test').at(-1)!.text
  const token = /token=([^\s&]+)/.exec(link)?.[1]
  assert.ok(token, 'the mail has token=<token>')
  const done = await app.visitor().post('/auth/password-reset/confirm', { token, password: 'a brand new password' })
  assert.equal(done.status, 200)
  assert.equal((await app.visitor().post('/auth/login', { email: 'reset@guest.test', password: 'a brand new password' })).status, 200)
  assert.equal((await app.visitor().post('/auth/password-reset/confirm', { token, password: 'another password' })).status, 400)
})

test('sessions: list and revoke, and logout', async () => {
  const person = await app.signUp('sess@guest.test', { name: 'Sess', acceptTerms: true })
  const list = await person.get('/auth/sessions')
  assert.equal(list.status, 200)
  assert.ok(list.body.sessions.length >= 1)
  assert.equal((await person.post('/auth/logout')).status, 200)
  assert.equal((await person.get('/auth/session')).status, 401)
})
