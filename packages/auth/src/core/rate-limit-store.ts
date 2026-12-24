// src/sedim/auth/core/rate-limit-store.ts
// Where login attempts are counted. Memory is the default and works for one server.
// Several servers or serverless need Redis, so that they share one count:
//
//   import { Redis } from 'ioredis'
//   rateLimiter: { store: new RedisRateLimitStore(new Redis(process.env.REDIS_URL!)) }

export interface RateLimitStore {
  /** Adds one attempt and returns the count in the current window. Must be atomic. */
  increment(key: string, windowMs: number): number | Promise<number>
  delete(key: string, windowMs: number): void | Promise<void>
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private entries = new Map<string, { count: number; expiresAt: number }>()
  private nextSweep = 0

  increment(key: string, windowMs: number): number {
    const now = Date.now()
    if (now > this.nextSweep) {
      for (const [k, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(k)
      this.nextSweep = now + 60_000
    }
    const entry = this.entries.get(key)
    if (!entry || entry.expiresAt <= now) {
      this.entries.set(key, { count: 1, expiresAt: now + windowMs })
      return 1
    }
    return ++entry.count
  }

  delete(key: string): void {
    this.entries.delete(key)
  }
}

/** The commands used here. ioredis, redis and @upstash/redis clients all fit. */
export interface RedisClientLike {
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<unknown>
  del(key: string): Promise<unknown>
}

export class RedisRateLimitStore implements RateLimitStore {
  // counts on this server while Redis is down, so an outage does not allow unlimited guesses
  private fallback = new InMemoryRateLimitStore()

  constructor(
    private client: RedisClientLike,
    private prefix = 'sedim:rl:',
  ) {}

  // The window number is part of the key, so a count can never outlive its window,
  // even if the process stops between incr and expire.
  private key(key: string, windowMs: number): string {
    return `${this.prefix}${key}:${Math.floor(Date.now() / windowMs)}`
  }

  async increment(key: string, windowMs: number): Promise<number> {
    try {
      const redisKey = this.key(key, windowMs)
      const count = await this.client.incr(redisKey)
      await this.client.expire(redisKey, Math.ceil(windowMs / 1000))
      return count
    } catch (err) {
      console.error('[sedim/auth] Redis rate limit failed, counting in memory:', err)
      return this.fallback.increment(key, windowMs)
    }
  }

  async delete(key: string, windowMs: number): Promise<void> {
    this.fallback.delete(key)
    await this.client.del(this.key(key, windowMs)).catch(() => {}) // it expires by itself
  }
}
