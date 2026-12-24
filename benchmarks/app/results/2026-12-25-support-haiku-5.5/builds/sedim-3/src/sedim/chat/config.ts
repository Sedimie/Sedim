// src/sedim/chat/config.ts
// Connects chat to your auth and delivery. What people may do is in rules.ts.

import { resolveConfig } from '../auth/adapters/framework/framework-config'
import { validateRequest } from '../auth/adapters/framework/operations'
import { authConfig } from '../auth/config'
import { createRateLimiter } from '../auth/core/rate-limit'
import { chatDb } from '../chat-adapter'
import { type Bus, MemoryBus } from './bus'
import { createChatHandler } from './handler'
import { chatRules } from './rules'

const auth = resolveConfig(authConfig)

// Kept on globalThis because development servers load this file again after every change.
const shared = globalThis as { sedimChatBus?: Bus }
shared.sedimChatBus ??= new MemoryBus()

/** Other people only see the name, never the email address. Use nameOf in rules.ts for your own names. */
const toPerson = (user: { id: string; email: string } | null) =>
  user && { id: user.id, name: user.email.split('@')[0] ?? 'User', email: user.email }

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
}

export const chatHandler = createChatHandler({
  db: chatDb,
  rules: chatRules,
  bus: shared.sedimChatBus,
  // Must be the path where the routes are mounted.
  basePath: '/chat',
  getUserId: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user.id ?? null,
  findUserById: async id => toPerson(await auth.db.findUserById(id)),
  findUserByEmail: async email => toPerson(await auth.db.findUserByEmail(email)),
  // counted where auth counts, so a Redis store there covers chat too
  limit: (key, maxAttempts, windowMs) => createRateLimiter({ maxAttempts, windowMs }).take(`chat:${key}`),
})
