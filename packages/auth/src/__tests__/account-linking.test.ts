import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { discordProvider, githubProvider, resolveConfig } from '../adapters/framework/framework-config.js'
import {
  confirmPasswordReset,
  createMagicLink,
  createOAuthRedirect,
  createPasswordResetToken,
  handleOAuthCallback,
  loginWithPassword,
  signupWithPassword,
  validateRequest,
  verifyMagicLink,
} from '../adapters/framework/operations.js'
import type { DatabaseAdapter, OAuthAccount } from '../adapters/types.js'
import { createMockDb } from './mock-db.js'

const PASSWORD = 'correct horse battery'
let db: DatabaseAdapter
let mock: ReturnType<typeof createMockDb>

const config = () =>
  resolveConfig({
    db,
    secret: 's'.repeat(32),
    basePath: '/api/auth',
    providers: [discordProvider('id', 'secret'), githubProvider('id', 'secret')],
  })

// answers the token exchange, then the given bodies per URL
function provider(bodies: Record<string, unknown>) {
  vi.stubGlobal('fetch', async (url: string) =>
    Response.json(url.includes('token') ? { access_token: 't' } : bodies[url] ?? {}, { status: url.includes('token') || url in bodies ? 200 : 404 }),
  )
}
const discord = (id: string, email: string | null, verified: boolean) =>
  provider({ 'https://discord.com/api/users/@me': { id, email, verified } })
const github = (id: number, emails: { email: string; primary: boolean; verified: boolean }[]) =>
  provider({ 'https://api.github.com/user': { id, email: null }, 'https://api.github.com/user/emails': emails })
const callback = (id: string) => handleOAuthCallback(db, config(), id, 'code', 'verifier')

beforeEach(() => {
  mock = createMockDb()
  const accounts: OAuthAccount[] = []
  db = {
    ...mock,
    createOAuthAccount: async (a: OAuthAccount) => void accounts.push(a),
    findOAuthAccount: async (p: string, u: string) => accounts.find(a => a.providerId === p && a.providerUserId === u) ?? null,
  } as unknown as DatabaseAdapter
  vi.stubEnv('APP_URL', 'https://app.example.com')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('account linking', () => {
  it('refuses a provider email that is not verified', async () => {
    await signupWithPassword(db, '1.1.1.1', 'victim@example.com', PASSWORD)
    discord('attacker', 'victim@example.com', false)
    expect(await callback('discord')).toEqual({ ok: false, error: 'oauth-email-unverified' })
    expect((await callback('discord')).ok).toBe(false)
  })

  it('keeps GitHub users with a private email apart', async () => {
    github(1, [{ email: 'one@example.com', primary: true, verified: true }])
    const one = await callback('github')
    github(2, [{ email: 'two@example.com', primary: true, verified: true }])
    const two = await callback('github')
    if (!one.ok || !two.ok) throw new Error('sign-in failed')
    expect(one.data.user.id).not.toBe(two.data.user.id)
    expect(one.data.user.email).toBe('one@example.com')
  })

  it('refuses a GitHub account without a verified email', async () => {
    github(3, [{ email: 'victim@example.com', primary: true, verified: false }])
    expect(await callback('github')).toEqual({ ok: false, error: 'oauth-email-unverified' })
  })

  it.each(['oauth', 'magic link'])('locks out whoever signed up first with your email (%s)', async way => {
    const attacker = await signupWithPassword(db, '6.6.6.6', 'you@example.com', PASSWORD)
    if (!attacker.ok) throw new Error('setup failed')
    if (way === 'oauth') {
      discord('you', 'You@Example.com', true)
      const r = await callback('discord')
      if (!r.ok) throw new Error(r.error)
      expect(r.data.user.id).toBe(attacker.data.user.id)
    } else {
      const link = await createMagicLink(db, 'you@example.com')
      if (!link.ok || !(await verifyMagicLink(db, link.data.token)).ok) throw new Error('magic link failed')
    }
    expect((await loginWithPassword(db, '6.6.6.6', 'you@example.com', PASSWORD)).ok).toBe(false)
    expect(await validateRequest(db, attacker.data.token)).toBeNull()
  })

  it('keeps the password of an account that proved its email', async () => {
    await signupWithPassword(db, '1.1.1.1', 'mine@example.com', PASSWORD)
    const reset = await createPasswordResetToken(db, 'mine@example.com')
    if (!reset.ok) throw new Error('setup failed')
    await confirmPasswordReset(db, reset.data.token, 'a new password 1')
    discord('me', 'mine@example.com', true)
    expect((await callback('discord')).ok).toBe(true)
    expect((await loginWithPassword(db, '1.1.1.1', 'mine@example.com', 'a new password 1')).ok).toBe(true)
  })

  it('sends the provider a full callback URL', () => {
    const r = createOAuthRedirect(config(), 'github')
    if (!r.ok) throw new Error(r.error)
    expect(r.data.url.searchParams.get('redirect_uri')).toBe('https://app.example.com/api/auth/oauth/github/callback')
  })
})
