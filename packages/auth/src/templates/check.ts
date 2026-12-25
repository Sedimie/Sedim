// src/sedim/auth/check.ts
// Checks every feature of auth in your finished app: npx tsx --test {{SRC_DIR}}/sedim/auth/check.ts
// If your product leaves a feature out on purpose, remove its test.

import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { newPerson, type App } from '../people'
import { startApp } from '../testing'
// #if totp
import { generateTotpCode } from './core/totp'
// #endif
// #if passkeys
import { passkeyDevice } from './passkey-device'
// #endif

const AUTH = '{{API_BASE_PATH}}'
/** New addresses in each run, because Postgres and MySQL keep the ones of the last. */
const RUN = Date.now().toString(36)
const mail = (name: string) => `${name}-${RUN}@example.com`
const PASSWORD = 'correct horse battery'

let app: App
before(async () => { app = await startApp() })
after(() => app.stop())

/** The path of the link in the newest email. It is sent in the background, so it may take a moment. */
async function link(to: string): Promise<URL> {
  for (let i = 0; i < 50; i++) {
    const found = app.mails(to).at(-1)?.text.match(/https?:\/\/\S+/)?.[0]
    if (found) return new URL(found)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`no email with a link for ${to}`)
}
const login = async (email: string, password = PASSWORD) => {
  const visitor = app.visitor()
  return { visitor, answer: await visitor.post(`${AUTH}/login`, { email, password }) }
}

test('signup, login, session and logout', async () => {
  const ann = await newPerson(app, mail('login'))
  assert.equal((await ann.get(`${AUTH}/session`)).body.user.email, mail('login'))
  assert.equal((await login(mail('login'), 'not the password')).answer.status, 401)
  const { visitor, answer } = await login(mail('login'))
  assert.equal(answer.status, 200)
  assert.equal((await visitor.post(`${AUTH}/logout`)).status, 200)
  assert.equal((await visitor.get(`${AUTH}/session`)).status, 401)
  assert.equal((await ann.get(`${AUTH}/session`)).status, 200)
})

test('sessions are listed and can be ended', async () => {
  const ann = await newPerson(app, mail('sessions'))
  const { visitor } = await login(mail('sessions'))
  assert.equal((await ann.get(`${AUTH}/sessions`)).body.sessions.length, 2)
  assert.equal((await ann.post(`${AUTH}/sessions/revoke-all`)).status, 200)
  assert.equal((await visitor.get(`${AUTH}/session`)).status, 401)
})

test('password reset', async () => {
  const ann = await newPerson(app, mail('reset'))
  assert.equal((await ann.post(`${AUTH}/password-reset/request`, { email: mail('reset') })).status, 200)
  const token = (await link(mail('reset'))).searchParams.get('token')
  assert.equal((await app.visitor().post(`${AUTH}/password-reset/confirm`, { token, password: 'a brand new password' })).status, 200)
  assert.equal((await ann.get(`${AUTH}/session`)).status, 401)
  assert.equal((await login(mail('reset'), 'a brand new password')).answer.status, 200)
})

test('password change', async () => {
  const ann = await newPerson(app, mail('change'))
  assert.equal((await ann.post(`${AUTH}/password/change`, { password: PASSWORD, newPassword: 'a brand new password' })).status, 200)
  assert.equal((await login(mail('change'), 'a brand new password')).answer.status, 200)
})

test('email change', async () => {
  const ann = await newPerson(app, mail('old'))
  const asked = await ann.post(`${AUTH}/email/change`, { email: mail('new'), password: PASSWORD })
  assert.equal(asked.status, 200, `${asked.body.error}: with a beforeSignup rule, this needs beforeEmailChange in rules.ts`)
  const { pathname, search } = await link(mail('new'))
  await ann.get(pathname + search)
  assert.equal((await ann.get(`${AUTH}/session`)).body.user.email, mail('new'))
})

test('account deletion', async () => {
  const ann = await newPerson(app, mail('delete'))
  assert.equal((await ann.post(`${AUTH}/account/delete`, { password: PASSWORD })).status, 200)
  assert.equal((await login(mail('delete'))).answer.status, 401)
})
// #if totp

test('two-factor login', async () => {
  const email = mail('totp')
  const ann = await newPerson(app, email)
  const setup = await ann.post(`${AUTH}/totp/setup`)
  assert.equal(setup.status, 200, setup.body.error)
  const { secret, setupToken } = setup.body
  const enabled = await ann.post(`${AUTH}/totp/enable`, { setupToken, code: generateTotpCode(secret) })
  assert.equal(enabled.status, 200, enabled.body.error)
  const { visitor, answer } = await login(email)
  assert.equal(answer.body.requiresTotp, true)
  assert.equal((await visitor.get(`${AUTH}/session`)).status, 401)
  // each code works once, so this one is of the next 30 seconds
  assert.equal((await visitor.post(`${AUTH}/totp/verify`, { code: generateTotpCode(secret, Date.now() + 30_000) })).status, 200)
  assert.equal((await visitor.get(`${AUTH}/session`)).status, 200)
  const second = (await login(email)).visitor
  assert.equal((await second.post(`${AUTH}/totp/backup`, { code: enabled.body.backupCodes[0] })).status, 200)
  assert.equal((await second.post(`${AUTH}/totp/disable`, { code: enabled.body.backupCodes[1] })).status, 200)
  assert.equal((await login(email)).answer.body.requiresTotp, undefined)
})
// #endif
// #if teams

test('teams: invite, join, and nobody else gets in', async () => {
  const ann = await newPerson(app, mail('team-owner'))
  const bob = await newPerson(app, mail('team-member'))
  const eve = await newPerson(app, mail('team-outsider'))
  const created = await ann.post(`${AUTH}/teams/create`, { name: 'Acme' })
  assert.equal(created.status, 201, created.body.error)
  const teamId = created.body.team.id
  assert.equal((await ann.post(`${AUTH}/teams/invite`, { teamId, email: mail('team-member') })).status, 200)
  const token = (await link(mail('team-member'))).searchParams.get('token')
  assert.equal((await eve.post(`${AUTH}/teams/join`, { token })).status, 403)
  assert.equal((await bob.post(`${AUTH}/teams/join`, { token })).status, 200)
  assert.equal((await bob.get(`${AUTH}/teams/members?teamId=${teamId}`)).body.members.length, 2)
  assert.equal((await eve.get(`${AUTH}/teams/members?teamId=${teamId}`)).status, 404)
})
// #endif
// #if passkeys

test('passkeys: add one and sign in with it', async () => {
  const ann = await newPerson(app, mail('passkey'))
  const device = passkeyDevice(ann.base)
  const { options } = (await ann.post(`${AUTH}/passkeys/options`, { password: PASSWORD })).body
  const added = await ann.post(`${AUTH}/passkeys/add`, { name: 'Laptop', response: device.register(options) })
  assert.equal(added.status, 201, added.body.error)
  const visitor = app.visitor()
  const asked = (await visitor.post(`${AUTH}/passkeys/login/options`)).body.options
  assert.equal((await visitor.post(`${AUTH}/passkeys/login`, { response: device.signIn(asked) })).status, 200)
  assert.equal((await visitor.get(`${AUTH}/session`)).body.user.email, mail('passkey'))
})
// #endif
// #if jwt

test('tokens for other services', async () => {
  const ann = await newPerson(app, mail('jwt'))
  const answer = await ann.post(`${AUTH}/refresh`)
  assert.equal(answer.status, 200, answer.body.error)
  assert.equal(answer.body.accessToken.split('.').length, 3)
  assert.equal((await app.visitor().post(`${AUTH}/refresh`)).status, 401)
})
// #endif
