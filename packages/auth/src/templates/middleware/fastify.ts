// src/sedim/auth/middleware.ts (re-exported from src/sedim/auth/index.ts)
// ── Fastify auth hooks ─────────────────────────────────────────
// Use these in your routes:
//   import { sessionHook, requireAuth } from './sedim/auth'
//   app.addHook('onRequest', sessionHook)   // attach user to all requests
//   app.get('/protected', { preHandler: [requireAuth] }, handler)

import { createFastifySessionHook, requireAuth } from './adapters/framework/fastify.js'
import { authConfig } from './config.js'

export const sessionHook = createFastifySessionHook(authConfig)
export { requireAuth }
