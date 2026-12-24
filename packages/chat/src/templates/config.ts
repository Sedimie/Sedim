// src/sedim/chat/config.ts
// Connects chat to your auth and delivery. This is the file to edit.

// #if redis
import { Redis } from 'ioredis'
// #endif
import { resolveConfig } from '../auth/adapters/framework/framework-config.js'
import { validateRequest } from '../auth/adapters/framework/operations.js'
import { authConfig } from '../auth/config.js'
import { createRateLimiter } from '../auth/core/rate-limit.js'
import { chatDb } from '../chat-adapter.js'
import { type Bus, MemoryBus, RedisBus } from './bus.js'
import { createChatHandler } from './handler.js'

const auth = resolveConfig(authConfig)

// #if redis
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379'
// #endif

// Kept on globalThis because development servers load this file again after every change.
const shared = globalThis as { sedimChatBus?: Bus }
// #if single-server
shared.sedimChatBus ??= new MemoryBus()
// #endif
// #if redis
shared.sedimChatBus ??= new RedisBus(new Redis(REDIS_URL), new Redis(REDIS_URL))
// #endif

/** What other people see. The full email address stays private. Use your own profile names here. */
const toPerson = (user: { id: string; email: string } | null) => user && { id: user.id, name: user.email.split('@')[0] ?? 'User' }

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
}

export const chatHandler = createChatHandler({
  db: chatDb,
  bus: shared.sedimChatBus,
  // Must be the path where the routes are mounted.
  basePath: '{{API_BASE_PATH}}',
  getUserId: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user.id ?? null,
  findUserById: async id => toPerson(await auth.db.findUserById(id)),
  findUserByEmail: async email => toPerson(await auth.db.findUserByEmail(email)),
  // counted where auth counts, so a Redis store there covers chat too
  limit: (key, maxAttempts, windowMs) => createRateLimiter({ maxAttempts, windowMs }).take(`chat:${key}`),
})
