// src/sedim/chat/config.ts
// Connects chat to your auth and delivery. This is the file to edit.

import { resolveConfig } from '../auth/adapters/framework/framework-config'
import { validateRequest } from '../auth/adapters/framework/operations'
import { authConfig } from '../auth/config'
import { createRateLimiter } from '../auth/core/rate-limit'
import { chatDb } from '../chat-adapter'
import { type Bus, MemoryBus } from './bus'
import { createChatHandler } from './handler'

const auth = resolveConfig(authConfig)

// Kept on globalThis because development servers load this file again after every change.
const shared = globalThis as { sedimChatBus?: Bus }
shared.sedimChatBus ??= new MemoryBus()

/** What other people see. The full email address stays private. Use your own profile names here. */
const toPerson = (user: { id: string; email: string } | null) => {
  if (!user) return null
  const at = user.email.lastIndexOf('@')
  // an address without an @ has no domain, and cannot talk to anyone
  return at < 1
    ? { id: user.id, name: 'User', domain: '' }
    : { id: user.id, name: user.email.slice(0, at), domain: user.email.slice(at + 1).toLowerCase() }
}

function readCookie(request: Request, name: string): string | null {
  const pair = request.headers
    .get('cookie')
    ?.split(/;\s*/)
    .find(part => part.startsWith(`${name}=`))
  try {
    return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null
  } catch {
    return null // not a cookie of ours
  }
}

export const chatHandler = createChatHandler({
  db: chatDb,
  bus: shared.sedimChatBus,
  // Must be the path where the routes are mounted.
  basePath: '/chat',
  getUserId: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user.id ?? null,
  findUserById: async id => toPerson(await auth.db.findUserById(id)),
  findUserByEmail: async email => toPerson(await auth.db.findUserByEmail(email)),
  // counted where auth counts, so a Redis store there covers chat too
  limit: (key, maxAttempts, windowMs) => createRateLimiter({ maxAttempts, windowMs }).take(`chat:${key}`),
})
