import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  completeTotpLogin,
  confirmPasswordReset,
  createMagicLink,
  createPasswordResetToken,
  loginWithPassword,
  revokeSession,
  signupWithPassword,
  validateRequest,
} from '../adapters/framework/operations.js'
import { encryptTotpSecret, readPendingMfa, signPendingMfa } from '../core/totp-crypto.js'
import { generateTotpSecret } from '../core/totp.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { createMockDb } from './mock-db.js'

// password hashing is slow on purpose, and slower while other tests run
vi.setConfig({ testTimeout: 20_000 })

// The website and README make these promises, so they are tested through the real operations.
// The limiters are module-level, so every test uses its own email address.
const SECRET = 'test-secret-at-least-32-characters-long'
const PASSWORD = 'correct horse battery'
let db: DatabaseAdapter

beforeEach(() => {
  db = createMockDb() as unknown as DatabaseAdapter
})

const login = async (email: string, ip: string, password: string) => {
  const r = await loginWithPassword(db, ip, email, password)
  return r.ok ? 'ok' : r.error
}

describe('login protection', () => {
  it('locks the account after 10 failures, even from 10 different addresses', async () => {
    const email = 'lock@example.com'
    await signupWithPassword(db, '10.0.0.1', email, PASSWORD)
    for (let i = 0; i < 10; i++) {
      expect(await login(email, `10.0.1.${i}`, 'wrong')).toBe('invalid-credentials')
    }
    expect(await login(email, '10.0.2.1', PASSWORD)).toBe('account-locked')
  })

  it('limits one address after 5 failures', async () => {
    const email = 'limit@example.com'
    await signupWithPassword(db, '10.0.0.1', email, PASSWORD)
    for (let i = 0; i < 5; i++) await login(email, '10.0.3.1', 'wrong')
    expect(await login(email, '10.0.3.1', PASSWORD)).toBe('rate-limited')
  })

  it('stores only a hash of the session token', async () => {
    const r = await signupWithPassword(db, '10.0.0.1', 'hash@example.com', PASSWORD)
    if (!r.ok) throw new Error(r.error)
    expect(r.data.session.id).not.toBe(r.data.token)
    expect(await validateRequest(db, r.data.token)).not.toBeNull()
    expect(await validateRequest(db, r.data.session.id)).toBeNull()
  })

  it('ends every session when the password is reset, and does not reveal unknown emails', async () => {
    const email = 'reset@example.com'
    const s = await signupWithPassword(db, '10.0.0.1', email, PASSWORD)
    const reset = await createPasswordResetToken(db, email)
    if (!s.ok || !reset.ok) throw new Error('setup failed')
    expect((await confirmPasswordReset(db, reset.data.token, 'a new password 1')).ok).toBe(true)
    expect(await validateRequest(db, s.data.token)).toBeNull()
    expect((await createPasswordResetToken(db, 'nobody@example.com')).ok).toBe(true)
  })

  it('treats an email address as one account, however it is typed', async () => {
    await signupWithPassword(db, '10.0.0.1', 'Case@Example.com', PASSWORD)
    expect(await login(' case@example.COM ', '10.0.4.1', PASSWORD)).toBe('ok')
  })

  it("does not end another user's session", async () => {
    const a = await signupWithPassword(db, '10.0.0.1', 'own@example.com', PASSWORD)
    const b = await signupWithPassword(db, '10.0.0.1', 'other@example.com', PASSWORD)
    if (!a.ok || !b.ok) throw new Error('setup failed')
    await revokeSession(db, b.data.user.id, a.data.session.id)
    expect(await validateRequest(db, a.data.token)).not.toBeNull()
    await revokeSession(db, a.data.user.id, a.data.session.id)
    expect(await validateRequest(db, a.data.token)).toBeNull()
  })

  it('limits reset emails without saying so', async () => {
    await signupWithPassword(db, '10.0.0.1', 'flood@example.com', PASSWORD)
    const send = async () => {
      const r = await createPasswordResetToken(db, 'flood@example.com')
      return r.ok && r.data.token !== ''
    }
    expect([await send(), await send(), await send(), await send()]).toEqual([true, true, true, false])
  })

  it('limits how many magic links one address can be sent', async () => {
    const send = () => createMagicLink(db, 'magic@example.com', '10.0.0.1')
    for (let i = 0; i < 3; i++) expect((await send()).ok).toBe(true)
    expect(await send()).toEqual({ ok: false, error: 'rate-limited' })
  })

  it('limits wrong two-factor codes', async () => {
    const s = await signupWithPassword(db, '10.0.0.1', 'totp@example.com', PASSWORD)
    if (!s.ok) throw new Error(s.error)
    const { user } = s.data
    await db.createTotpCredential({ userId: user.id, secret: encryptTotpSecret(generateTotpSecret(), SECRET), lastUsedCounter: null })
    const attempt = async () => {
      const r = await completeTotpLogin(db, SECRET, user, 'wrong!', '10.0.0.1')
      return r.ok ? 'ok' : r.error
    }
    for (let i = 0; i < 5; i++) expect(await attempt()).toBe('totp-invalid')
    expect(await attempt()).toBe('rate-limited')
  })

  it('only accepts a two-factor cookie that the password step signed', () => {
    const cookie = signPendingMfa('user-1', SECRET)
    expect(readPendingMfa(cookie, SECRET)).toBe('user-1')
    expect(readPendingMfa('pending:user-1', SECRET)).toBeNull()
    expect(readPendingMfa(cookie.replace('user-1', 'user-2'), SECRET)).toBeNull()
    expect(readPendingMfa(cookie, 'another secret')).toBeNull()
    expect(readPendingMfa(undefined, SECRET)).toBeNull()
    vi.useFakeTimers({ now: Date.now() + 6 * 60 * 1000 })
    expect(readPendingMfa(cookie, SECRET)).toBeNull()
    vi.useRealTimers()
  })
})

describe('two signups at the same moment', () => {
  it('makes one account, and tells the other that the email is taken', async () => {
    const results = await Promise.all([1, 2].map(i => signupWithPassword(db, `10.0.0.${i}`, 'twins@example.com', PASSWORD)))
    expect(results.map(r => (r.ok ? 'ok' : r.error)).sort()).toEqual(['email-taken', 'ok'])
  })
})
