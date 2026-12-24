import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthRules } from '../adapters/framework/framework-config.js'
import { createMagicLink, signupWithPassword, startTotpSetup } from '../adapters/framework/operations.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { createMockDb } from './mock-db.js'

let db: DatabaseAdapter
beforeEach(() => void (db = createMockDb() as unknown as DatabaseAdapter))

const refuse: AuthRules = {
  beforeSignup: ({ email, input }) => (email.endsWith('@bad.io') || input['invite'] === 'used' ? { status: 403, error: 'no' } : undefined),
}

describe('auth rules', () => {
  it('stops a signup before anything is stored', async () => {
    expect(await signupWithPassword(db, 'ip', ' A@BAD.io ', 'password123', refuse)).toEqual({ ok: false, status: 403, error: 'no' })
    expect(await signupWithPassword(db, 'ip', 'a@ok.io', 'password123', refuse, { invite: 'used' })).toMatchObject({ status: 403 })
    expect(await db.findUserByEmail('a@bad.io')).toBeNull()
  })

  it('covers magic links, for new accounts only', async () => {
    expect(await createMagicLink(db, 'b@bad.io', 'ip', refuse)).toMatchObject({ ok: false, status: 403 })
    await db.createUser({ email: 'old@bad.io', passwordHash: null })
    expect((await createMagicLink(db, 'old@bad.io', 'ip', refuse)).ok).toBe(true)
  })

  it('asks for a confirmed address before 2FA, unless a rule says no', async () => {
    const user = await db.createUser({ email: 'two@ok.io', passwordHash: null })
    const secret = 's'.repeat(32)
    expect(await startTotpSetup(db, user, secret, 'app')).toEqual({ ok: false, error: 'email-unverified' })
    expect((await startTotpSetup(db, user, secret, 'app', { confirmEmailBefore2fa: false })).ok).toBe(true)
  })

  it('tells you once about each new account', async () => {
    const afterSignup = vi.fn()
    await signupWithPassword(db, 'ip', 'c@ok.io', 'password123', { afterSignup }, { plan: 'pro' })
    await signupWithPassword(db, 'ip', 'c@ok.io', 'password123', { afterSignup })
    expect(afterSignup).toHaveBeenCalledOnce()
    expect(afterSignup.mock.calls[0]![1]).toEqual({ email: 'c@ok.io', method: 'password', input: { plan: 'pro' } })
  })
})
