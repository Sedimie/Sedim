// ── Auth barrel ───────────────────────────────────────────────
// Import from here, not from individual files.

export { authConfig } from './config'
export { authRouter, inviteRouter, csrfGuard, initAuth } from './router'
export { sessionMiddleware, requireAuth } from './middleware'
export type { User } from './adapters/types'
export type { Session, SessionValidationResult } from './core/session'
