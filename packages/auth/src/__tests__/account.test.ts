import { beforeEach, describe, expect, it } from 'vitest'
import { confirmEmailChange, handleAccount } from '../adapters/framework/account.js'
import { resolveConfig, type AuthRules } from '../adapters/framework/framework-config.js'
import {
  confirmPasswordReset, createPasswordResetToken, enableTotp, loginWithPassword, signupWithPassword, startTotpSetup, validateRequest,
  startSession,
} from '../adapters/framework/operations.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { verifyAccessToken } from '../core/jwt.js'
import { generateTotpCode } from '../core/totp.js'
import { setRateLimitStore } from '../core/rate-limit.js'
import { InMemoryRateLimitStore } from '../core/rate-limit-store.js'
import { createMockDb } from './mock-db.js'

const SECRET = 's'.repeat(32)
const PASSWORD = 'correct horse battery'
let mock: ReturnType<typeof createMockDb>
let db: DatabaseAdapter
let mails: { to: string; text: string }[]
let n = 0
let email: string

const setup = (rules: AuthRules = {}) =>
  resolveConfig({ db, secret: SECRET, rules: { sendEmail: mail => void mails.push(mail), ...rules } })

async function person(address = email) {
  const r = await signupWithPassword(db, `ip-${n}`, address, PASSWORD)
  if (!r.ok) throw new Error(r.error)
  return { ...r.data.user, token: r.data.token }
}
const link = (to: string) => mails.find(m => m.to === to && m.text.includes('token='))!.text.match(/token=(\S+)/)![1]!

beforeEach(() => {
  setRateLimitStore(new InMemoryRateLimitStore()) // the ids of the mock start again at 1
  mock = createMockDb()
  db = mock as unknown as DatabaseAdapter
  mails = []
  email = `account${++n}@example.com`
})

describe('password/change', () => {
  it('needs the old password, keeps this device and signs out the others', async () => {
    const rc = setup()
    const u = await person()
    const other = await loginWithPassword(db, `ip-${n}`, email, PASSWORD)
    if (!other.ok) throw new Error(other.error)
    const change = (password: unknown, newPassword: unknown = 'a brand new one') => handleAccount(rc, 'password/change', u.token, { password, newPassword })
    expect(await change('wrong password')).toMatchObject({ status: 403, body: { error: 'password-wrong' } })
    expect(await change(undefined)).toMatchObject({ status: 400 })
    expect(await change(PASSWORD, 'short')).toMatchObject({ status: 400, body: { error: 'password-length' } })
    const changed = await change(PASSWORD)
    expect(changed).toMatchObject({ status: 200 })
    expect(await validateRequest(db, changed.session!.token)).not.toBeNull()
    expect(await validateRequest(db, u.token)).toBeNull()
    expect(await validateRequest(db, other.data.token)).toBeNull()
    expect((await loginWithPassword(db, 'x', email, 'a brand new one')).ok).toBe(true)
  })

  it('stops guessing with a stolen session', async () => {
    const rc = setup()
    const { token } = await person()
    const tries = await Promise.all(Array.from({ length: 8 }, () => handleAccount(rc, 'account/delete', token, { password: 'guess guess' })))
    expect(tries.filter(t => t.status === 429)).toHaveLength(3)
    expect((await handleAccount(rc, 'account/delete', token, { password: PASSWORD })).status).toBe(429)
  })
})

describe('email/change', () => {
  const next = () => `new-${email}`

  it('changes only once the new address is proven, in the session that asked', async () => {
    const rc = setup()
    const u = await person()
    expect((await handleAccount(rc, 'email/change', u.token, { email: ` ${next().toUpperCase()}`, password: PASSWORD })).status).toBe(200)
    await Promise.resolve()
    expect((await db.findUserById(u.id))!.email).toBe(email)
    const token = link(next())
    const stranger = await person(`stranger-${email}`)
    expect((await confirmEmailChange(rc, stranger.token, token)).status).toBe(400)
    expect((await confirmEmailChange(rc, null, token)).status).toBe(401)
    const forged = `${token.split('.')[0]}.${Buffer.from('victim@example.com').toString('base64url')}`
    expect((await confirmEmailChange(rc, u.token, forged)).status).toBe(400)
    expect((await confirmEmailChange(rc, u.token, token)).status).toBe(200)
    expect(await db.findUserById(u.id)).toMatchObject({ email: next(), emailVerified: true })
    expect((await confirmEmailChange(rc, u.token, token)).status).toBe(400)
  })

  it('refuses a taken address and one that was taken in the meantime', async () => {
    const rc = setup()
    const u = await person()
    await person(`taken-${email}`)
    expect((await handleAccount(rc, 'email/change', u.token, { email: `taken-${email}`, password: PASSWORD })).status).toBe(409)
    await handleAccount(rc, 'email/change', u.token, { email: next(), password: PASSWORD })
    await person(next())
    mock.updateUser = async () => { throw new Error('UNIQUE constraint failed') }
    expect((await confirmEmailChange(rc, u.token, link(next()))).status).toBe(409)
  })

  it('cannot be used to get around a signup rule', async () => {
    const u = await person()
    const body = { email: next(), password: PASSWORD }
    expect(await handleAccount(setup({ beforeSignup: () => {} }), 'email/change', u.token, body)).toMatchObject({ body: { error: 'email-change-off' } })
    const rules: AuthRules = { beforeSignup: () => {}, beforeEmailChange: () => ({ status: 403, error: 'domain-blocked' }) }
    expect(await handleAccount(setup(rules), 'email/change', u.token, body)).toMatchObject({ body: { error: 'domain-blocked' } })
  })
})

describe('account/delete', () => {
  it('removes the person, their sessions, and calls your rule first', async () => {
    const gone: string[] = []
    const u = await person()
    const answer = await handleAccount(setup({ beforeDelete: user => void gone.push(user.email) }), 'account/delete', u.token, { password: PASSWORD })
    expect(answer).toMatchObject({ status: 200, signedOut: true })
    expect(gone).toEqual([email])
    expect(await db.findUserById(u.id)).toBeNull()
    expect(await validateRequest(db, u.token)).toBeNull()
  })

  it('asks the other modules before your rule removes anything, and lets your rule refuse before they end anything', async () => {
    const u = await person()
    const steps: string[] = []
    let failing = 'checkDelete'
    const step = (name: string) => async () => {
      steps.push(name)
      if (failing === name) throw new Error(name)
    }
    const rc = { ...setup({ beforeDelete: step('beforeDelete') }), checkDelete: step('checkDelete'), onDelete: step('onDelete') }
    const leave = () => handleAccount(rc, 'account/delete', u.token, { password: PASSWORD })
    await expect(leave()).rejects.toThrow('checkDelete')
    expect(steps.splice(0)).toEqual(['checkDelete'])
    failing = 'beforeDelete'
    await expect(leave()).rejects.toThrow('beforeDelete')
    expect(steps.splice(0)).toEqual(['checkDelete', 'beforeDelete'])
    expect(await db.findUserById(u.id)).not.toBeNull()
    failing = ''
    expect(await leave()).toMatchObject({ status: 200 })
    expect(steps).toEqual(['checkDelete', 'beforeDelete', 'onDelete', 'onDelete'])
  })

  it('asks people without a password to have signed in just now', async () => {
    const rc = setup()
    const u = await person()
    const { token } = await startSession(db, await db.updateUser(u.id, { passwordHash: null }))
    for (const [id, s] of mock.sessions) mock.sessions.set(id, { ...s, createdAt: new Date(Date.now() - 11 * 60_000) })
    expect(await handleAccount(rc, 'account/delete', token, {})).toMatchObject({ status: 403, body: { error: 'sign-in-again' } })
    for (const [id, s] of mock.sessions) mock.sessions.set(id, { ...s, createdAt: new Date() })
    expect((await handleAccount(rc, 'account/delete', token, {})).status).toBe(200)
  })
})

describe('a password reset and 2FA', () => {
  async function reset(verified: boolean) {
    const u = await person()
    await db.updateUser(u.id, { emailVerified: verified })
    const start = await startTotpSetup(db, u, SECRET, 'app')
    if (!start.ok) throw new Error(start.error)
    await enableTotp(db, SECRET, u.id, start.data.setupToken, generateTotpCode(start.data.secret))
    const r = await createPasswordResetToken(db, email)
    if (!r.ok) throw new Error(r.error)
    await confirmPasswordReset(db, r.data.token, 'the owner is back')
    return db.findTotpCredential(u.id)
  }
  it('lets the owner of an address back in when someone else locked it', async () => expect(await reset(false)).toBeNull())
  it('never removes the 2FA of someone who confirmed their address', async () => expect(await reset(true)).not.toBeNull())
})

describe('refresh', () => {
  it('gives a short token while the session lives, and none after', async () => {
    const rc = setup()
    const u = await person()
    const { status, body } = await handleAccount(rc, 'refresh', u.token, {})
    expect(status).toBe(200)
    expect(verifyAccessToken(body['accessToken'] as string, SECRET)?.sub).toBe(u.id)
    await db.deleteAllUserSessions(u.id)
    expect((await handleAccount(rc, 'refresh', u.token, {})).status).toBe(401)
  })
})
