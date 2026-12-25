// src/sedim/auth-adapter.ts
// Wires auth to your D1 database, and to two things that are different on Cloudflare Workers.

import { waitUntil } from 'cloudflare:workers'
import { and, eq, lt, sql } from 'drizzle-orm'
import { db } from '{{DB_INSTANCE_IMPORT}}'
import { createDrizzleAdapter } from './auth/adapters/drizzle.js'
import { setRateLimitStore } from './auth/core/rate-limit.js'
import { authSchema, rateLimits } from './auth/schema.js'

export const dbAdapter = createDrizzleAdapter(db, authSchema, eq, and, lt)

// A Worker runs in many places at once, so login attempts are counted in the database
setRateLimitStore({
  async increment(key, windowMs) {
    const now = Date.now()
    // one key in a hundred clears what is over, so the table stays small
    if (Math.random() < 0.01) await db.delete(rateLimits).where(lt(rateLimits.expiresAt, now))
    const isOver = sql`${rateLimits.expiresAt} <= ${now}`
    const [row] = await db
      .insert(rateLimits)
      .values({ key, count: 1, expiresAt: now + windowMs })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          count: sql`case when ${isOver} then 1 else ${rateLimits.count} + 1 end`,
          expiresAt: sql`case when ${isOver} then ${now + windowMs} else ${rateLimits.expiresAt} end`,
        },
      })
      .returning({ count: rateLimits.count })
    return row!.count
  },
  async delete(key) {
    await db.delete(rateLimits).where(eq(rateLimits.key, key))
  },
})

// Workers stop after the answer too. Sedim asks for more time the way Vercel does it, and this passes that on
Object.assign(globalThis, { [Symbol.for('@vercel/request-context')]: { get: () => ({ waitUntil }) } })
