import { afterEach, describe, expect, it, vi } from 'vitest'
import { loginWithPassword, signupWithPassword } from '../adapters/framework/operations.js'
import { resolveConfig } from '../adapters/framework/framework-config.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { setRateLimitStore } from '../core/rate-limit.js'
import { InMemoryRateLimitStore, RedisRateLimitStore } from '../core/rate-limit-store.js'
import { createMockDb } from './mock-db.js'

function fakeRedis() {
  const counts = new Map<string, number>()
  return {
    counts,
    incr: vi.fn(async (key: string) => {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      return counts.get(key) ?? 0
    }),
    expire: vi.fn(async () => 1),
    del: vi.fn(async (key: string) => counts.delete(key)),
  }
}

const newDb = () => createMockDb() as unknown as DatabaseAdapter

afterEach(() => {
  setRateLimitStore(new InMemoryRateLimitStore())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('rate limits', () => {
  it('stops guesses that arrive at the same time', async () => {
    const db = newDb()
    await signupWithPassword(db, '1.1.1.1', 'burst@example.com', 'right password 1')
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) => loginWithPassword(db, '9.9.9.9', 'burst@example.com', `wrong ${i}`)),
    )
    expect(results.filter(r => !r.ok && r.error === 'invalid-credentials')).toHaveLength(5)
    expect(results.filter(r => !r.ok && r.error === 'rate-limited')).toHaveLength(25)
  })

  it('does not count correct logins', async () => {
    const db = newDb()
    await signupWithPassword(db, '1.1.1.1', 'often@example.com', 'right password 1')
    for (let i = 0; i < 8; i++) {
      expect((await loginWithPassword(db, '9.9.9.9', 'often@example.com', 'right password 1')).ok).toBe(true)
    }
  })

  it('login uses the store from the auth config', async () => {
    const redis = fakeRedis()
    const db = newDb()
    resolveConfig({ db, secret: 's'.repeat(32), rateLimiter: { store: new RedisRateLimitStore(redis) } })
    await loginWithPassword(db, '9.9.9.9', 'redis@example.com', 'wrong')
    expect([...redis.counts.keys()][0]).toMatch(/^sedim:rl:login:9\.9\.9\.9:redis@example\.com:\d+$/)
    expect(redis.expire).toHaveBeenCalledWith(expect.any(String), 900)
  })

  it('shares one count between servers', async () => {
    const redis = fakeRedis()
    const [a, b] = [new RedisRateLimitStore(redis), new RedisRateLimitStore(redis)]
    vi.useFakeTimers({ now: 0 })
    await a.increment('k', 1000)
    expect(await b.increment('k', 1000)).toBe(2)
    await a.delete('k', 1000)
    expect(await b.increment('k', 1000)).toBe(1)
  })

  it('still limits while Redis is down', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const down = async () => Promise.reject(new Error('down'))
    const store = new RedisRateLimitStore({ incr: down, expire: down, del: down })
    await store.increment('k', 60_000)
    expect(await store.increment('k', 60_000)).toBe(2)
    await expect(store.delete('k', 60_000)).resolves.toBeUndefined()
  })

  it('starts again after the window and forgets old keys', () => {
    vi.useFakeTimers({ now: 0 })
    const store = new InMemoryRateLimitStore()
    store.increment('old', 1000)
    vi.setSystemTime(61_000)
    expect(store.increment('new', 1000)).toBe(1)
    expect((store as unknown as { entries: Map<string, unknown> }).entries.has('old')).toBe(false)
    expect(store.increment('old', 1000)).toBe(1)
  })
})
