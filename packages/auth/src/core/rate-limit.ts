// src/sedim/auth/core/rate-limit.ts
// Attempt limits for auth. Change the numbers at the bottom to suit your app.

import { InMemoryRateLimitStore, type RateLimitStore } from './rate-limit-store.js'

let sharedStore: RateLimitStore = new InMemoryRateLimitStore()

/** Called with `rateLimiter.store` from your auth config. */
export function setRateLimitStore(store: RateLimitStore): void {
  sharedStore = store
}

export interface RateLimitConfig {
  /** Attempts allowed per window. */
  maxAttempts: number
  /** Window size in milliseconds. */
  windowMs: number
}

export interface RateLimiter {
  /**
   * Counts an attempt and returns false when it is over the limit. Call it BEFORE the slow
   * work: counting afterwards lets many parallel requests through at once.
   */
  take(key: string): Promise<boolean>
  /** Forgets the attempts. Call after a success. */
  clear(key: string): Promise<void>
}

export function createRateLimiter({ maxAttempts, windowMs }: RateLimitConfig): RateLimiter {
  return {
    take: async key => (await sharedStore.increment(key, windowMs)) <= maxAttempts,
    clear: async key => sharedStore.delete(key, windowMs),
  }
}

const MINUTE = 60 * 1000

/** Per IP and email. */
export const loginLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 15 * MINUTE })
/** Per email, from all addresses together. */
export const accountLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 15 * MINUTE })
/** Per IP and email. */
export const signupLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 15 * MINUTE })
/** Magic links and password resets, per email. */
export const emailLimiter = createRateLimiter({ maxAttempts: 3, windowMs: 15 * MINUTE })
/** Authenticator and backup codes, per user. */
export const totpLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 5 * MINUTE })
/** Passwords asked for again before a change to the account, per user. */
export const confirmLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 5 * MINUTE })
// #if teams
/** New teams and invitations, per user. */
export const inviteLimiter = createRateLimiter({ maxAttempts: 50, windowMs: 60 * MINUTE })
// #endif

export const buildLoginKey = (ip: string, email: string) => `login:${ip}:${email}`
export const buildAccountKey = (email: string) => `account:${email}`
export const buildSignupKey = (ip: string, email: string) => `signup:${ip}:${email}`
export const buildEmailKey = (email: string) => `email:${email}`
export const buildTotpKey = (userId: string) => `totp:${userId}`
