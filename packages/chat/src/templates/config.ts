// src/sedim/chat/config.ts
// Connects chat to your auth and delivery. What people may do is in rules.ts.

// #if redis
import { Redis } from 'ioredis'
// #endif
// #if sedim-auth
import { resolveConfig } from '../auth/adapters/framework/framework-config.js'
import { validateRequest } from '../auth/adapters/framework/operations.js'
import { authConfig } from '../auth/config.js'
import { createRateLimiter } from '../auth/core/rate-limit.js'
// #endif
import { chatDb } from '../chat-adapter.js'
import { type Bus, MemoryBus, RedisBus } from './bus.js'
import { DiskFiles } from './files.js'
import { type ChatConfig, createChatHandler } from './handler.js'
import { chatLinks } from './links.js'
// #if push
import { createPush } from './push.js'
// #endif
import { chatRules } from './rules.js'
import { createChatService } from './service.js'
// #if own-users
import { chatUsers } from '../chat-users.js'
import { createRateLimiter } from './rate-limit.js'
// #endif
// #if sedim-auth

const auth = resolveConfig(authConfig)
// #endif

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

// #if sedim-auth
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

// #endif
// #if push
const sessionOf = async (request: Request) => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.session.id ?? null
async function isLive(sessionId: string, userId: string): Promise<boolean> {
  const session = await auth.db.findSession(sessionId)
  return session?.userId === userId && session.expiresAt > new Date()
}

// #endif
const chatConfig: ChatConfig = {
  db: chatDb,
  rules: chatRules,
  bus: shared.sedimChatBus,
  // Attachments. A folder is right for one server. For several or serverless, see AGENTS.md. Remove it for no attachments
  files: new DiskFiles(process.env['CHAT_FILES_DIR'] ?? 'chat-files'),
  // #if push
  push: createPush({ db: chatDb, secret: auth.secret, siteUrl: auth.appUrl, sessionOf, isLive }),
  // #endif
  // Notifications open this page. Change it if your chat is somewhere else.
  page: '/chat',
  ...chatLinks,
  // Must be the path where the routes are mounted.
  basePath: '{{API_BASE_PATH}}',
  // #if own-users
  ...chatUsers,
  // shortcut: counted per server, share a store between several servers, see createRateLimiter
  // #endif
  // #if sedim-auth
  getUserId: async request => (await validateRequest(auth.db, readCookie(request, auth.cookieName)))?.user.id ?? null,
  findUserById: async id => toPerson(await auth.db.findUserById(id)),
  findUserByEmail: async email => toPerson(await auth.db.findUserByEmail(email)),
  // counted where auth counts, so a Redis store there covers chat too
  // #endif
  limit: (key, maxAttempts, windowMs) => createRateLimiter({ maxAttempts, windowMs }).take(`chat:${key}`),
}

export const chatHandler = createChatHandler(chatConfig)

/** For your own code. Every function takes the id of the signed-in user first. */
export const chat = createChatService(chatConfig)
