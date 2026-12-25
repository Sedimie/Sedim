import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discordProvider, resolveConfig } from '../adapters/framework/framework-config.js'
import {
  completeTotpLogin, createEmailVerification, createMagicLink, disableTotp, enableTotp, handleOAuthCallback,
  loginWithPassword, signupWithPassword, startTotpSetup, verifyBackupCode, verifyEmail, verifyMagicLink,
} from '../adapters/framework/operations.js'
import type { DatabaseAdapter, OAuthAccount, User } from '../adapters/types.js'
import { generateTotpCode } from '../core/totp.js'
import { createMockDb } from './mock-db.js'

const SECRET = 's'.repeat(32)
const PASSWORD = 'correct horse battery'
let db: DatabaseAdapter
let n = 0
let email: string

async function user(): Promise<User> {
  const r = await signupWithPassword(db, `ip-${n}`, email, PASSWORD)
  if (!r.ok) throw new Error(r.error)
  return r.data.user
}
async function verifiedUser(): Promise<User> {
  const u = await user()
  return db.updateUser(u.id, { emailVerified: true })
}
async function turnOn(u: User) {
  const setup = await startTotpSetup(db, u, SECRET, 'app.example.com')
  if (!setup.ok) throw new Error(setup.error)
  const on = await enableTotp(db, SECRET, u.id, setup.data.setupToken, generateTotpCode(setup.data.secret))
  if (!on.ok) throw new Error(on.error)
  return { ...setup.data, ...on.data }
}

beforeEach(() => {
  const accounts: OAuthAccount[] = []
  db = {
    ...createMockDb(),
    createOAuthAccount: async (a: OAuthAccount) => void accounts.push(a),
    findOAuthAccount: async (p: string, id: string) => accounts.find(a => a.providerId === p && a.providerUserId === id) ?? null,
  } as unknown as DatabaseAdapter
  email = `user${++n}@example.com` // limits are per address
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('2FA at sign-in', () => {
  it('asks for a code after password, magic link and OAuth', async () => {
    const u = await verifiedUser()
    await turnOn(u)
    const sessions = (await db.findAllUserSessions(u.id)).length

    expect(await loginWithPassword(db, 'x', email, PASSWORD)).toMatchObject({ data: { needsTotp: true, token: '' } })

    const link = await createMagicLink(db, email)
    expect(await verifyMagicLink(db, link.ok ? link.data.token : '')).toMatchObject({ data: { needsTotp: true, token: '' } })

    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(url.includes('token') ? { access_token: 't' } : { id: '1', email, verified: true }))
    const config = resolveConfig({ db, secret: SECRET, providers: [discordProvider('id', 'secret')] })
    expect(await handleOAuthCallback(db, config, 'discord', 'c', 'v')).toMatchObject({ data: { needsTotp: true, token: '' } })

    expect(await db.findAllUserSessions(u.id)).toHaveLength(sessions)
  })
})

describe('turning 2FA on', () => {
  it('saves nothing until the first code is right', async () => {
    const u = await verifiedUser()
    const setup = await startTotpSetup(db, u, SECRET, 'app')
    if (!setup.ok) throw new Error(setup.error)
    expect(await enableTotp(db, SECRET, u.id, setup.data.setupToken, '000')).toEqual({ ok: false, error: 'totp-invalid' })
    expect(await db.findTotpCredential(u.id)).toBeNull()
  })

  it('does not accept a setup from another user, a changed one or an old one', async () => {
    const u = await verifiedUser()
    const setup = await startTotpSetup(db, u, SECRET, 'app')
    if (!setup.ok) throw new Error(setup.error)
    const { setupToken, secret } = setup.data
    expect(await enableTotp(db, SECRET, 'someone-else', setupToken, generateTotpCode(secret))).toMatchObject({ error: 'token-invalid' })
    expect(await enableTotp(db, SECRET, u.id, `${setupToken.slice(0, -2)}xx`, generateTotpCode(secret))).toMatchObject({ error: 'token-invalid' })
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000 })
    expect(await enableTotp(db, SECRET, u.id, setupToken, generateTotpCode(secret))).toMatchObject({ error: 'token-expired' })
  })

  it('needs a confirmed email, because the first proof of an address removes 2FA', async () => {
    const u = await user()
    expect(await startTotpSetup(db, u, SECRET, 'app', { confirmEmailBefore2fa: true })).toEqual({ ok: false, error: 'email-unverified' })
  })

  it('cannot be used twice', async () => {
    const u = await verifiedUser()
    await turnOn(u)
    expect(await startTotpSetup(db, u, SECRET, 'app')).toEqual({ ok: false, error: 'totp-already-enabled' })
  })

  it('does not accept the setup code again at sign-in', async () => {
    const u = await verifiedUser()
    const { secret } = await turnOn(u)
    expect(await completeTotpLogin(db, SECRET, u.id, generateTotpCode(secret), 'x')).toMatchObject({ error: 'totp-invalid' })
    expect(await completeTotpLogin(db, SECRET, u.id, generateTotpCode(secret, Date.now() + 30_000), 'x')).toMatchObject({ ok: true })
  })
})

describe('turning 2FA off', () => {
  it('needs a code, and removes the backup codes too', async () => {
    const u = await verifiedUser()
    const { backupCodes } = await turnOn(u)
    expect(await disableTotp(db, SECRET, u.id, '000000')).toMatchObject({ error: 'totp-invalid' })
    expect(await disableTotp(db, SECRET, u.id, backupCodes[0]!)).toMatchObject({ ok: true })
    expect(await db.findTotpCredential(u.id)).toBeNull()
    expect(await verifyBackupCode(db, u.id, backupCodes[1]!)).toMatchObject({ error: 'backup-code-invalid' })
  })
})

describe('confirming an email', () => {
  it('only works for the account that asked, once, and keeps its password', async () => {
    const u = await user()
    const mail = await createEmailVerification(db, u)
    const token = mail.ok ? mail.data.token : ''
    expect(await verifyEmail(db, 'someone-else', token)).toMatchObject({ error: 'token-invalid' })
    expect(await verifyEmail(db, u.id, token)).toMatchObject({ data: { user: { emailVerified: true } } })
    expect(await verifyEmail(db, u.id, token)).toMatchObject({ error: 'token-invalid' })
    expect(await loginWithPassword(db, 'x', email, PASSWORD)).toMatchObject({ ok: true })
  })
})
