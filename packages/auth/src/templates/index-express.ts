// src/sedim/auth/index.ts
// ── Auth barrel ───────────────────────────────────────────────
// Import from here, not from individual files:
//   import { authRouter, sessionMiddleware, requireAuth } from './sedim/auth'

export { authConfig } from './config.js'
export { authRouter } from './router.js'
export { sessionMiddleware, requireAuth } from './middleware.js'
export type { User, OtpToken, OAuthAccount, TotpCredential, BackupCode } from './adapters/types.js'
export type { Session, SessionValidationResult } from './core/session.js'
// #if email-password
export { hashPassword, verifyPassword, needsRehash } from './core/hash-password.js'
// #endif
export { generateSessionToken, hashSessionToken } from './core/generate-token.js'
export { buildSession, validateSession } from './core/session.js'
// #if rbac
export { hasPermission, requireRole } from './core/rbac.js'
// #endif
// #if abac
export { requireAbac } from './adapters/framework/operations.js'
// #endif
// #if teams
export { teamRole } from './adapters/framework/teams.js'
export type { Team, TeamMember, TeamRole } from './adapters/types.js'
// #endif
